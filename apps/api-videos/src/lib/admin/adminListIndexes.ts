/**
 * The admin list indexes and counts of migration 0154 (#191, #689), and the admin job that fills
 * them: 'search.rebuild-admin-lists'.
 *
 * - `index_counters`: counts kept by triggers. `search_videos:visible` (the index status page's
 *   total) counts the rows with rowid <= upto; the job counts the rest in rowid batches, so the
 *   count is exact while it runs and complete once upto reaches COUNTED_ALL. The creators:* counts
 *   follow creator_totals and are complete from the start.
 * - `creator_totals`: one row per videos user (profile, channels, videos, tier, last limit hit),
 *   kept by triggers. Rows of users who existed before the migration are recomputed by the job,
 *   one statement per batch of users, after which the triggers keep them exact.
 * - `admin_posts`: every post that is not deleted (shared-types search/admin-posts.ts); the job
 *   writes the posts stored before.
 *
 * Readers use these only once the job has finished (search_meta markers); until then they keep
 * their previous path. The job runs only when an admin starts it (index-rebuild kind
 * 'admin-lists'): each delivery does one bounded step and queues the next; a failed step is
 * retried with backoff by the admin-jobs queue and, after the last retry, listed on the Errors page.
 * Every step is idempotent (recomputes are absolute, the count advance is guarded by `upto`).
 */
import { adminPostStatements, COMMUNITY_POST_KEY, r2Version, type AdminJob, type SearchDb, type SearchStatement } from '@al-ummah/shared-types';
import { createExclusiveJob, listJobs, type JobEnv, type JobOutcome } from './jobs';
import { logger } from '../logger';
import { ADMIN_LISTS_LEASE_KEY, withPassLease } from '../search/passLease';

export const ADMIN_LISTS_JOB = 'search.rebuild-admin-lists' as const;
export const ADMIN_LISTS_TARGET = 'admin-list-indexes';
/** `upto` of a complete rowid-seeded counter (every row counted; 2^53 - 1, exact in JS and D1). */
export const COUNTED_ALL = 9007199254740991;
/** Rows of search_videos counted per statement. */
export const COUNT_BATCH = 2000;
/** Users recomputed per statement. */
export const USER_BATCH = 100;
/** Posts read from R2 per step. */
export const POST_BATCH = 50;
/** Statements (count batches or user batches) per job step. */
export const STATEMENTS_PER_STEP = 10;

export const VISIBLE_VIDEOS_COUNTER = 'search_videos:visible';

export type AdminListIndex = 'creators' | 'posts';
export const adminIndexCompleteKey = (index: AdminListIndex) => `admin-index:complete:${index}`;

/**
 * The job's phases, in order. The user phases recompute every user any source names (profiles,
 * channel and video owners, tier holders, users with limit hits), then every row creator_totals
 * already has: rows the triggers created before the job (with partial, possibly negative counts)
 * are made exact, and those with nothing left are dropped.
 */
export type AdminListsPhase = 'videos-count' | 'profiles' | 'channel-owners' | 'video-owners' | 'tiers' | 'limit-hitters' | 'existing-rows' | 'posts' | 'finish';
const PHASES: AdminListsPhase[] = ['videos-count', 'profiles', 'channel-owners', 'video-owners', 'tiers', 'limit-hitters', 'existing-rows', 'posts', 'finish'];
type UserPhase = 'profiles' | 'channel-owners' | 'video-owners' | 'tiers' | 'limit-hitters' | 'existing-rows';
const USER_PHASES = new Set<AdminListsPhase>(['profiles', 'channel-owners', 'video-owners', 'tiers', 'limit-hitters', 'existing-rows']);

export interface AdminListsEnv extends JobEnv {
	community_posts?: R2Bucket;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** A maintained count: its value, and whether every row is counted. Null when the counter does not exist. */
export async function readCounter(db: SearchDb, name: string): Promise<{ value: number; complete: boolean } | null> {
	const row = await db.prepare('SELECT value, upto FROM index_counters WHERE name = ?').bind(name).first<{ value: number; upto: number }>();
	if (!row) return null;
	return { value: Math.max(0, Number(row.value) || 0), complete: Number(row.upto) >= COUNTED_ALL };
}

/** Several counts in one query (missing ones read 0). */
export async function readCounters(db: SearchDb, names: string[]): Promise<Map<string, number>> {
	const out = new Map<string, number>(names.map((n) => [n, 0]));
	if (!names.length) return out;
	const { results } = await db
		.prepare('SELECT name, value FROM index_counters WHERE name IN (SELECT value FROM json_each(?))')
		.bind(JSON.stringify(names))
		.all<{ name: string; value: number }>();
	for (const r of results ?? []) out.set(r.name, Math.max(0, Number(r.value) || 0));
	return out;
}

/** Whether the job has filled the index (readers use it only then). False when the table is missing. */
export async function isAdminIndexComplete(db: SearchDb | undefined, index: AdminListIndex): Promise<boolean> {
	if (!db) return false;
	try {
		const row = await db.prepare('SELECT 1 AS x FROM search_meta WHERE key = ?').bind(adminIndexCompleteKey(index)).first<{ x: number }>();
		return !!row;
	} catch (error) {
		logger.warn('[AdminListIndexes] Completeness check failed', { index, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

// ---------------------------------------------------------------------------
// Creators: absolute recompute of a batch of users
// ---------------------------------------------------------------------------

/**
 * One statement that sets each user's row from the sources (indexed lookups per user: the
 * ownership owner index, the assignments key, the limit hits user index). D1 runs it as one
 * write, so trigger deltas before it are overwritten and those after it apply to an exact row.
 */
export function recomputeCreatorsStatement(db: SearchDb, userIds: string[]): SearchStatement {
	return db
		.prepare(
			`INSERT INTO creator_totals (user_id, is_profile, channels, videos, tier_id, last_hit_at, sort_name, name_key, handle_key, email_key)
			 SELECT u.value,
			        COALESCE(p.is_deleted = 0, 0),
			        (SELECT COUNT(*) FROM content_ownership c WHERE c.kind = 'channel' AND c.owner_id = u.value AND c.is_deleted = 0),
			        (SELECT COUNT(*) FROM content_ownership v WHERE v.kind = 'video' AND v.owner_id = u.value AND v.is_deleted = 0),
			        (SELECT a.tier_id FROM creator_tier_assignments a WHERE a.user_id = u.value),
			        (SELECT MAX(h.hit_at) FROM upload_limit_hits h WHERE h.user_id = u.value),
			        lower(COALESCE(p.admin_title, p.handle, u.value)), lower(p.admin_title), lower(p.handle), lower(p.email)
			 FROM json_each(?) u
			 LEFT JOIN content_ownership p ON p.kind = 'profile' AND p.id = u.value AND p.is_deleted = 0
			 WHERE u.value IS NOT NULL AND u.value <> ''
			 ON CONFLICT(user_id) DO UPDATE SET
			   is_profile = excluded.is_profile, channels = excluded.channels, videos = excluded.videos, tier_id = excluded.tier_id,
			   last_hit_at = excluded.last_hit_at, sort_name = excluded.sort_name, name_key = excluded.name_key,
			   handle_key = excluded.handle_key, email_key = excluded.email_key
			 WHERE creator_totals.is_profile IS NOT excluded.is_profile OR creator_totals.channels IS NOT excluded.channels
			   OR creator_totals.videos IS NOT excluded.videos OR creator_totals.tier_id IS NOT excluded.tier_id
			   OR creator_totals.last_hit_at IS NOT excluded.last_hit_at OR creator_totals.sort_name IS NOT excluded.sort_name
			   OR creator_totals.name_key IS NOT excluded.name_key OR creator_totals.handle_key IS NOT excluded.handle_key
			   OR creator_totals.email_key IS NOT excluded.email_key`,
		)
		.bind(JSON.stringify(userIds));
}

/** The next batch of user ids of a phase after `after` (each a seek on a key or an index). */
async function nextUsers(db: SearchDb, phase: UserPhase, after: string): Promise<string[]> {
	const sql: Record<UserPhase, string> = {
		profiles: `SELECT id AS u FROM content_ownership WHERE kind = 'profile' AND id > ? ORDER BY id LIMIT ?`,
		'channel-owners': `SELECT DISTINCT owner_id AS u FROM content_ownership WHERE kind = 'channel' AND owner_id > ? ORDER BY owner_id LIMIT ?`,
		'video-owners': `SELECT DISTINCT owner_id AS u FROM content_ownership WHERE kind = 'video' AND owner_id > ? ORDER BY owner_id LIMIT ?`,
		tiers: `SELECT user_id AS u FROM creator_tier_assignments WHERE user_id > ? ORDER BY user_id LIMIT ?`,
		// idx_upload_limit_hits_user (user_id, hit_at)
		'limit-hitters': `SELECT DISTINCT user_id AS u FROM upload_limit_hits WHERE user_id > ? ORDER BY user_id LIMIT ?`,
		'existing-rows': `SELECT user_id AS u FROM creator_totals WHERE user_id > ? ORDER BY user_id LIMIT ?`,
	};
	const query = sql[phase];
	const { results } = await db.prepare(query).bind(after, USER_BATCH).all<{ u: string }>();
	return (results ?? []).map((r) => String(r.u));
}

// ---------------------------------------------------------------------------
// Visible videos count: rowid batches
// ---------------------------------------------------------------------------

/**
 * Count the next batch of search_videos rows into the counter. Returns true once every row is
 * counted. Guarded by `upto`, so a retried step never counts a batch twice.
 */
export async function advanceVisibleCount(db: SearchDb): Promise<boolean> {
	const counter = await db.prepare('SELECT upto FROM index_counters WHERE name = ?').bind(VISIBLE_VIDEOS_COUNTER).first<{ upto: number }>();
	if (!counter) throw new Error('index_counters has no visible-video count (migration 0154 not applied)');
	const upto = Number(counter.upto);
	if (upto >= COUNTED_ALL) return true;
	const edge = await db
		.prepare('SELECT rowid AS r FROM search_videos WHERE rowid > ? ORDER BY rowid LIMIT 1 OFFSET ?')
		.bind(upto, COUNT_BATCH - 1)
		.first<{ r: number }>();
	// No full batch left: count the rest and mark the count complete in the same statement
	const to = edge ? Number(edge.r) : COUNTED_ALL;
	const result = await db
		.prepare(
			`UPDATE index_counters SET
			   value = value + (SELECT COUNT(*) FROM search_videos WHERE rowid > ?1 AND rowid <= ?2 AND visible = 1),
			   upto = ?2
			 WHERE name = ?3 AND upto = ?1`,
		)
		.bind(upto, to, VISIBLE_VIDEOS_COUNTER)
		.run();
	// Another step moved `upto` first (a redelivered message): not done here; the next call re-reads it
	const changed = Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0) > 0;
	return changed && to >= COUNTED_ALL;
}

// ---------------------------------------------------------------------------
// Posts: the stored posts written to admin_posts
// ---------------------------------------------------------------------------

async function indexPostsPage(env: AdminListsEnv, db: SearchDb, cursor: string | undefined): Promise<{ cursor: string | null; written: number }> {
	const bucket = env.community_posts;
	if (!bucket) throw new Error('community_posts is not bound');
	const page = await bucket.list({ prefix: 'posts/', limit: POST_BATCH, ...(cursor ? { cursor } : {}) });
	const statements: SearchStatement[] = [];
	for (const object of page.objects) {
		const match = COMMUNITY_POST_KEY.exec(object.key);
		if (!match || match[2] === 'index') continue;
		const stored = await bucket.get(object.key);
		if (!stored) continue;
		const record = await stored.json().catch(() => null);
		if (record === null) continue;
		// No R2 time: the oldest version, so a newer write is never overwritten
		const version = r2Version(stored) ?? 0;
		statements.push(...adminPostStatements(db, match[2], record, version, match[1]));
	}
	if (statements.length) await db.batch(statements);
	return { cursor: page.truncated && page.cursor ? page.cursor : null, written: statements.length };
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

async function setMeta(db: SearchDb, key: string): Promise<void> {
	await db
		.prepare(
			`INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.bind(key, new Date().toISOString(), Date.now())
		.run();
}

export function adminListsJobs(env: JobEnv, limit = 5): Promise<AdminJob[]> {
	return listJobs(env, { targetKind: 'user', targetId: ADMIN_LISTS_TARGET, limit });
}

/** Queue the job, or return the one already queued or running. Only an admin starts it. */
export async function startAdminListsRebuild(env: AdminListsEnv, actorId: string): Promise<{ job: AdminJob; existing: boolean }> {
	const active = async () => (await adminListsJobs(env)).find((job) => job.kind === ADMIN_LISTS_JOB && (job.status === 'queued' || job.status === 'running' || job.status === 'retrying'));
	const { job, existing } = await createExclusiveJob(env, { kind: ADMIN_LISTS_JOB, targetKind: 'user', targetId: ADMIN_LISTS_TARGET, params: { phase: 'videos-count' }, actorId }, active);
	if (!existing) logger.info('[AdminListIndexes] Queued', { jobId: job.id, status: job.status });
	return { job, existing };
}

/** One step: up to STATEMENTS_PER_STEP bounded statements (or one page of posts), then the next step is queued. */
export async function runAdminListsStep(env: AdminListsEnv, job: AdminJob): Promise<JobOutcome> {
	const db = env.SEARCH_DB;
	if (!db) throw new Error('SEARCH_DB is not bound');
	// One step at a time: a redelivered step overlapping the running one would write the counts twice
	const outcome = await withPassLease(db, ADMIN_LISTS_LEASE_KEY, () => adminListsStep(env, db, job));
	if (!outcome) throw new Error('Another admin list counts step is running; retrying');
	return outcome;
}

async function adminListsStep(env: AdminListsEnv, db: SearchDb, job: AdminJob): Promise<JobOutcome> {
	let phase = (PHASES.includes(job.params.phase as AdminListsPhase) ? job.params.phase : 'videos-count') as AdminListsPhase;
	let after = typeof job.params.after === 'string' ? job.params.after : '';
	let cursor = typeof job.params.cursor === 'string' ? job.params.cursor : undefined;
	let users = Number(job.params.users) || 0;
	let posts = Number(job.params.posts) || 0;
	const next = (p: AdminListsPhase) => {
		phase = PHASES[PHASES.indexOf(p) + 1] ?? 'finish';
		after = '';
		cursor = undefined;
	};

	if (phase === 'videos-count') {
		let done = false;
		for (let i = 0; i < STATEMENTS_PER_STEP && !done; i++) done = await advanceVisibleCount(db);
		if (done) next('videos-count');
	} else if (USER_PHASES.has(phase)) {
		for (let i = 0; i < STATEMENTS_PER_STEP; i++) {
			const ids = await nextUsers(db, phase as UserPhase, after);
			if (ids.length) {
				await recomputeCreatorsStatement(db, ids).run();
				users += ids.length;
				after = ids[ids.length - 1];
			}
			if (ids.length < USER_BATCH) {
				next(phase);
				break;
			}
		}
	} else if (phase === 'posts') {
		const page = await indexPostsPage(env, db, cursor);
		posts += page.written;
		if (page.cursor) cursor = page.cursor;
		else next('posts');
	} else {
		await setMeta(db, adminIndexCompleteKey('creators'));
		await setMeta(db, adminIndexCompleteKey('posts'));
		const videos = await readCounter(db, VISIBLE_VIDEOS_COUNTER);
		logger.info('[AdminListIndexes] Done', { jobId: job.id, users, posts, visibleVideos: videos?.value ?? null });
		return { done: true, result: { users, posts, visibleVideos: videos?.value ?? null } };
	}
	const params = { phase, ...(after ? { after } : {}), ...(cursor ? { cursor } : {}), users, posts };
	return { done: false, params, result: { phase, users, posts } };
}
