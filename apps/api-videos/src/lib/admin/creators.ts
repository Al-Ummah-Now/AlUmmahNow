/**
 * The videos admin's Creators page (creator tiers, lib/creatorTiers.ts).
 *
 * Lists every videos user: each profile in the ownership index, plus anyone
 * who holds a tier, owns a channel or has uploaded without a profile row.
 * Those who own a channel or uploaded but hold no tier are flagged
 * `needsTier`: their channels and videos stay visible, but they cannot upload
 * or create channels until an admin assigns a tier. Each row carries where
 * its tier came from (an admin, the super admin role or a subscription), the
 * current hour's and day's upload sessions and the limit hits of the last 7
 * days, the admin's cue to raise a limit.
 *
 * Counts come from grouped joins (one pass over each table), not a subquery
 * per user, so the page stays cheap with every profile in it.
 */
import {
	DEFAULT_TIER_ID,
	MAX_BULK_CREATOR_TIER,
	NO_CREATOR_TIER,
	SUPER_ADMIN_TIER_ASSIGNER,
	creatorTierOrigin,
	tierAllowsUploads,
	type AdminCreatorFilter,
	type AdminCreatorRow,
	type AdminPage,
	type AdminUserCreatorInfo,
	type AdminUserRow,
	type AdminUsersPage,
	type AdminCreatorsPage,
	type CreatorTier,
	type CreatorTierBulkResult,
	type CreatorTierCounts,
} from '@al-ummah/shared-types';
import { CreatorTierError, readAssignments, readDefaultTier, readTier, readTiers } from '../creatorTiers';
import { windowStart } from '../../middleware/rate-limit';
import { UPLOAD_SESSION_OPERATION } from '../../middleware/upload-limits';
import { cachedCount, likeTerm, pageOf, readMany, toUserRow } from './directory';
import { isAdminIndexComplete } from './adminListIndexes';
import { creatorIndexPage, creatorNoticesFromIndex, hitsOf, limitHittersSince, tierCountsFromIndex } from './creatorIndex';

export interface CreatorsEnv {
	SEARCH_DB?: D1Database;
	profiles: R2Bucket;
}

export interface CreatorsQuery {
	q?: string;
	/** needs_tier: content but no tier; assigned: holds a tier; limited: hit a limit in 7 days */
	filter?: AdminCreatorFilter;
	/** A tier id, or `none` for users without a tier */
	tierId?: string;
	page?: number;
	pageSize?: number;
	/** Keyset cursor of the next page (the previous page's `cursor`; index-backed list only) */
	cursor?: string;
}

type Row = Record<string, unknown>;

/** Every videos user with their tier and counts (one row per user). ?1 = start of the 7-day window. */
const CREATORS_SQL = `
	WITH people AS (
		SELECT id AS user_id FROM content_ownership WHERE kind = 'profile' AND is_deleted = 0
		UNION SELECT owner_id FROM content_ownership WHERE kind IN ('channel', 'video') AND is_deleted = 0 AND owner_id IS NOT NULL
		UNION SELECT user_id FROM creator_tier_assignments
	),
	owned AS (
		SELECT owner_id,
		       SUM(CASE WHEN kind = 'channel' THEN 1 ELSE 0 END) AS channels,
		       SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END) AS videos
		FROM content_ownership WHERE kind IN ('channel', 'video') AND is_deleted = 0 AND owner_id IS NOT NULL
		GROUP BY owner_id
	),
	hits AS (
		SELECT user_id, SUM(CASE WHEN hit_at >= ?1 THEN 1 ELSE 0 END) AS hits7d, MAX(hit_at) AS last_hit
		FROM upload_limit_hits GROUP BY user_id
	)
	SELECT p.user_id AS user_id,
	       a.tier_id AS tier_id,
	       COALESCE(o.channels, 0) AS channels,
	       COALESCE(o.videos, 0) AS videos,
	       COALESCE(h.hits7d, 0) AS hits7d,
	       h.last_hit AS last_hit,
	       pr.admin_title AS display_name, pr.handle AS user_name, pr.email AS email
	FROM people p
	LEFT JOIN creator_tier_assignments a ON a.user_id = p.user_id
	LEFT JOIN owned o ON o.owner_id = p.user_id
	LEFT JOIN hits h ON h.user_id = p.user_id
	LEFT JOIN content_ownership pr ON pr.kind = 'profile' AND pr.id = p.user_id`;

const NEEDS_TIER = 'tier_id IS NULL AND (channels > 0 OR videos > 0)';

export async function listCreators(env: CreatorsEnv, query: CreatorsQuery, nowMs = Date.now()): Promise<AdminCreatorsPage> {
	const db = env.SEARCH_DB as D1Database;
	const now = Math.floor(nowMs / 1000);
	const weekAgo = now - 7 * 86400;
	// Users without a row yet (before the Free backfill) are treated as Free: when Free allows uploads, nobody needs a tier
	const [defaultTier, unassignedTier, indexed] = await Promise.all([readDefaultTier(db), readTier(db, DEFAULT_TIER_ID), isAdminIndexComplete(db as never, 'creators')]);
	if (indexed) return listCreatorsFromIndex(env, query, nowMs, defaultTier, unassignedTier);
	// Until the admin job has filled creator_totals (migration 0154): the aggregate below
	// ('1 = 0', not '0': a bare integer in ORDER BY is a column number)
	const needsTierSql = tierAllowsUploads(unassignedTier) ? '1 = 0' : NEEDS_TIER;
	const { page, pageSize, offset } = pageOf(query.page, query.pageSize);
	const where: string[] = [];
	const binds: unknown[] = [weekAgo];
	const q = query.q?.trim().replace(/^@/, '');
	if (q) {
		binds.push(likeTerm(q), q);
		const like = `?${binds.length - 1}`;
		const exact = `?${binds.length}`;
		where.push(`(lower(display_name) LIKE ${like} ESCAPE '\\' OR lower(user_name) LIKE ${like} ESCAPE '\\' OR lower(email) LIKE ${like} ESCAPE '\\' OR user_id = ${exact})`);
	}
	if (query.filter === 'needs_tier') where.push(needsTierSql);
	if (query.filter === 'assigned') where.push('tier_id IS NOT NULL');
	if (query.filter === 'limited') where.push('hits7d > 0');
	if (query.tierId === NO_CREATOR_TIER) where.push('tier_id IS NULL');
	else if (query.tierId) {
		binds.push(query.tierId);
		where.push(`tier_id = ?${binds.length}`);
	}
	const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
	// The total and the needs-tier count each scan every profile (~33k on QA): reused for a minute per
	// filter (cachedCount, as the users list), so a page load costs one scan, not three. Under suite
	// load the three scans overloaded the search database and the Creators page failed to load (CRE-02).
	const filterKey = `creators:${query.filter ?? ''}:${query.tierId ?? ''}:${(q ?? '').toLowerCase().slice(0, 80)}`;
	const [total, rows, notices] = await Promise.all([
		cachedCount(db as never, filterKey, () =>
			db.prepare(`SELECT COUNT(*) AS n FROM (${CREATORS_SQL}) ${whereSql}`).bind(...binds).first<{ n: number }>().then((r) => Number(r?.n) || 0), nowMs),
		db
			.prepare(
				`SELECT * FROM (${CREATORS_SQL}) ${whereSql}
				 ORDER BY (${needsTierSql}) DESC, hits7d DESC, (tier_id IS NOT NULL) DESC, videos DESC, channels DESC, lower(COALESCE(display_name, user_name, user_id)), user_id
				 LIMIT ?${binds.length + 1} OFFSET ?${binds.length + 2}`,
			)
			.bind(...binds, pageSize, offset)
			.all<Row>(),
		// Distinct users over a week of limit hits (~212k rows on QA under suite load): reused for a minute too
		Promise.all([
			cachedCount(db as never, 'creators:hits24h', () =>
				db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM upload_limit_hits WHERE hit_at >= ?').bind(now - 86400).first<{ n: number }>().then((r) => Number(r?.n) || 0), nowMs),
			creatorNotices(db, nowMs, unassignedTier),
		]).then(([hits24h, n]) => ({ hits24h, hits7d: n.limitHits7d, needsTier: n.needsTier })),
	]);
	const needsTier = notices.needsTier;
	const list = rows.results ?? [];
	const items = await creatorRows(env, db, list, now, unassignedTier);
	return {
		items,
		total,
		page,
		pageSize,
		limitHits24h: Number(notices?.hits24h) || 0,
		limitHits7d: Number(notices?.hits7d) || 0,
		needsTier,
		defaultTier: defaultTier ? { id: defaultTier.id, name: defaultTier.name } : null,
	};
}

/** The page's rows with their profiles, tier assignments, assigners and upload usage (the page's users only). */
async function creatorRows(env: CreatorsEnv, db: D1Database, list: Row[], now: number, unassignedTier: CreatorTier | null): Promise<AdminCreatorRow[]> {
	const ids = list.map((r) => String(r.user_id));
	const [profiles, assignments, tiers, usage] = await Promise.all([
		readMany(env.profiles, ids),
		readAssignments(db, ids),
		readTiers(db),
		usageOf(db, ids, now),
	]);
	const assigners = await namesOf(db, [...new Set([...assignments.values()].map((a) => a.assignedBy))]);
	const tierById = new Map<string, CreatorTier>(tiers.map((t) => [t.id, t]));
	return list.map((r) => {
		const id = String(r.user_id);
		const user = toUserRow(id, profiles.get(id) ?? null, false, r);
		const assignment = assignments.get(id) ?? null;
		const channels = Math.max(0, Number(r.channels) || 0);
		const videos = Math.max(0, Number(r.videos) || 0);
		return {
			userId: id,
			displayName: user.displayName,
			userName: user.userName,
			email: user.email,
			avatarUrl: user.avatarUrl,
			assignment,
			origin: creatorTierOrigin(assignment),
			assignedByName: assignment ? assigners.get(assignment.assignedBy) ?? null : null,
			tierName: assignment ? tierById.get(assignment.tierId)?.name ?? assignment.tierId : null,
			needsTier: !assignment && !tierAllowsUploads(unassignedTier) && (channels > 0 || videos > 0),
			channels,
			videos,
			usage: usage.get(id) ?? { hour: 0, day: 0 },
			limitHits7d: Number(r.hits7d) || 0,
			lastLimitHitAt: r.last_hit ? new Date(Number(r.last_hit) * 1000).toISOString() : null,
		};
	});
}

/**
 * The Creators list from creator_totals (lib/admin/creatorIndex.ts): one keyset seek per page,
 * totals and notices from maintained counts. Names come from the profile row (indexed lookups).
 */
async function listCreatorsFromIndex(
	env: CreatorsEnv,
	query: CreatorsQuery,
	nowMs: number,
	defaultTier: CreatorTier | null,
	unassignedTier: CreatorTier | null,
): Promise<AdminCreatorsPage> {
	const db = env.SEARCH_DB as D1Database;
	const now = Math.floor(nowMs / 1000);
	const { page, pageSize } = pageOf(query.page, query.pageSize);
	const needsTierApplies = !tierAllowsUploads(unassignedTier);
	const [result, notices] = await Promise.all([
		creatorIndexPage(db, { q: query.q, filter: query.filter, tierId: query.tierId, page, pageSize, cursor: query.cursor, needsTierApplies, nowMs }),
		creatorNoticesFromIndex(db, nowMs, needsTierApplies),
	]);
	const ids = result.rows.map((r) => String(r.user_id));
	const [names, hits] = await Promise.all([
		ids.length
			? db
					.prepare(`SELECT id, admin_title AS display_name, handle AS user_name, email FROM content_ownership WHERE kind = 'profile' AND id IN (SELECT value FROM json_each(?))`)
					.bind(JSON.stringify(ids))
					.all<Row>()
					.then((r) => new Map((r.results ?? []).map((row) => [String(row.id), row])))
			: Promise.resolve(new Map<string, Row>()),
		hitsOf(db, ids, now - 7 * 86400),
	]);
	const list = result.rows.map((r) => {
		const id = String(r.user_id);
		const name = names.get(id);
		return { ...r, display_name: name?.display_name ?? null, user_name: name?.user_name ?? null, email: name?.email ?? null, hits7d: hits.get(id) ?? 0, last_hit: r.last_hit_at ?? null };
	});
	return {
		items: await creatorRows(env, db, list, now, unassignedTier),
		total: result.total,
		page,
		pageSize,
		cursor: result.cursor,
		limitHits24h: notices.limitHits24h,
		limitHits7d: notices.limitHits7d,
		needsTier: notices.needsTier,
		defaultTier: defaultTier ? { id: defaultTier.id, name: defaultTier.name } : null,
	};
}

/** The creator notices: users who need a tier, and who hit an upload limit in 7 days (each cached a minute). */
async function creatorNotices(db: D1Database, nowMs: number, unassignedTier: CreatorTier | null): Promise<{ needsTier: number; limitHits7d: number }> {
	if (await isAdminIndexComplete(db as never, 'creators')) {
		const n = await creatorNoticesFromIndex(db, nowMs, !tierAllowsUploads(unassignedTier), false);
		return { needsTier: n.needsTier, limitHits7d: n.limitHits7d };
	}
	const weekAgo = Math.floor(nowMs / 1000) - 7 * 86400;
	const [needsTier, limitHits7d] = await Promise.all([
		// Free allowing uploads covers everyone without a row yet: no scan
		tierAllowsUploads(unassignedTier)
			? Promise.resolve(0)
			: cachedCount(db as never, 'creators:needs-tier', () =>
					db.prepare(`SELECT COUNT(*) AS n FROM (${CREATORS_SQL}) WHERE ${NEEDS_TIER}`).bind(weekAgo).first<{ n: number }>().then((r) => Number(r?.n) || 0), nowMs),
		cachedCount(db as never, 'creators:hits7d', () =>
			db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM upload_limit_hits WHERE hit_at >= ?').bind(weekAgo).first<{ n: number }>().then((r) => Number(r?.n) || 0), nowMs),
	]);
	return { needsTier, limitHits7d };
}

/**
 * The Users list with each row's creator tier (where it came from, who
 * assigned it, needs a tier, limit hits this week) and the creator notices:
 * the tier is a property of a user, so the Users list carries what the
 * Creators page used to. Reads only the page's users (indexed lookups).
 */
export async function withCreatorInfo(env: CreatorsEnv, page: AdminPage<AdminUserRow>, nowMs = Date.now()): Promise<AdminUsersPage> {
	const db = env.SEARCH_DB as D1Database;
	const ids = page.items.map((u) => u.id);
	const weekAgo = Math.floor(nowMs / 1000) - 7 * 86400;
	const [defaultTier, unassignedTier] = await Promise.all([readDefaultTier(db), readTier(db, DEFAULT_TIER_ID)]);
	const [assignments, owners, hits, notices] = await Promise.all([
		readAssignments(db, ids),
		ids.length
			? db
					.prepare(
						`SELECT DISTINCT owner_id FROM content_ownership
						 WHERE kind IN ('channel', 'video') AND is_deleted = 0 AND owner_id IN (SELECT value FROM json_each(?))`,
					)
					.bind(JSON.stringify(ids))
					.all<{ owner_id: string }>()
					.then((r) => new Set((r.results ?? []).map((row) => row.owner_id)))
			: Promise.resolve(new Set<string>()),
		ids.length
			? db
					.prepare('SELECT user_id, COUNT(*) AS n FROM upload_limit_hits WHERE hit_at >= ? AND user_id IN (SELECT value FROM json_each(?)) GROUP BY user_id')
					.bind(weekAgo, JSON.stringify(ids))
					.all<{ user_id: string; n: number }>()
					.then((r) => new Map((r.results ?? []).map((row) => [row.user_id, Number(row.n) || 0])))
			: Promise.resolve(new Map<string, number>()),
		creatorNotices(db, nowMs, unassignedTier),
	]);
	const assigners = await namesOf(db, [...new Set([...assignments.values()].map((a) => a.assignedBy))]);
	const items = page.items.map((u) => {
		const assignment = assignments.get(u.id) ?? null;
		const creator: AdminUserCreatorInfo = {
			assignment,
			origin: creatorTierOrigin(assignment),
			assignedByName: assignment ? assigners.get(assignment.assignedBy) ?? null : null,
			needsTier: !assignment && !tierAllowsUploads(unassignedTier) && owners.has(u.id),
			limitHits7d: hits.get(u.id) ?? 0,
		};
		return { ...u, creator };
	});
	return { ...page, items, creators: { ...notices, defaultTier: defaultTier ? { id: defaultTier.id, name: defaultTier.name } : null } };
}

/** Display names (videos profiles) of the admins who assigned tiers. */
async function namesOf(db: D1Database, ids: string[]): Promise<Map<string, string>> {
	const real = ids.filter((id) => id && id !== SUPER_ADMIN_TIER_ASSIGNER);
	if (!real.length) return new Map();
	const { results } = await db
		.prepare(`SELECT id, admin_title, handle FROM content_ownership WHERE kind = 'profile' AND id IN (SELECT value FROM json_each(?))`)
		.bind(JSON.stringify(real))
		.all<{ id: string; admin_title: string | null; handle: string | null }>();
	const names = new Map<string, string>();
	for (const row of results ?? []) {
		const name = row.admin_title || row.handle;
		if (name) names.set(row.id, name);
	}
	return names;
}

/** Upload sessions counted for each user in the current hour and day. */
async function usageOf(db: D1Database, ids: string[], now: number): Promise<Map<string, { hour: number; day: number }>> {
	const usage = new Map<string, { hour: number; day: number }>();
	if (!ids.length) return usage;
	const { results } = await db
		.prepare(
			`SELECT user_id, period, count FROM upload_rate_windows
			 WHERE operation = ? AND user_id IN (SELECT value FROM json_each(?))
			   AND ((period = 'hour' AND window_start = ?) OR (period = 'day' AND window_start = ?))`,
		)
		.bind(UPLOAD_SESSION_OPERATION, JSON.stringify(ids), windowStart('hour', now), windowStart('day', now))
		.all<{ user_id: string; period: string; count: number }>();
	for (const row of results ?? []) {
		const entry = usage.get(row.user_id) ?? { hour: 0, day: 0 };
		if (row.period === 'hour' || row.period === 'day') entry[row.period] = Number(row.count) || 0;
		usage.set(row.user_id, entry);
	}
	return usage;
}

/** Users on each tier, and videos users (profiles) without a row yet (treated as Free until the backfill). */
export async function tierCounts(db: D1Database): Promise<CreatorTierCounts> {
	if (await isAdminIndexComplete(db as never, 'creators')) return tierCountsFromIndex(db);
	const [byTier, none] = await Promise.all([
		db.prepare('SELECT tier_id, COUNT(*) AS n FROM creator_tier_assignments GROUP BY tier_id').all<{ tier_id: string; n: number }>(),
		db
			.prepare(
				`SELECT COUNT(*) AS n FROM content_ownership p
				 WHERE p.kind = 'profile' AND p.is_deleted = 0
				   AND NOT EXISTS (SELECT 1 FROM creator_tier_assignments a WHERE a.user_id = p.id)`,
			)
			.first<{ n: number }>(),
	]);
	return {
		byTier: Object.fromEntries((byTier.results ?? []).map((r) => [r.tier_id, Number(r.n) || 0])),
		none: Number(none?.n) || 0,
	};
}

/** Users who hit an upload limit in the last 7 days. */
export async function limitHitsSince(db: D1Database, nowMs = Date.now()): Promise<number> {
	const since = Math.floor(nowMs / 1000) - 7 * 86400;
	if (await isAdminIndexComplete(db as never, 'creators')) return limitHittersSince(db, since);
	const row = await db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM upload_limit_hits WHERE hit_at >= ?').bind(since).first<{ n: number }>();
	return Number(row?.n) || 0;
}

const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Assign one tier for many users in one D1 batch (every account keeps a tier: null is refused).
 * Super admins' automatic Unlimited is never changed in bulk, and users who
 * already hold the tier from an admin are left alone (idempotent: running the
 * same change twice changes nothing the second time). `dryRun` returns the
 * plan without writing, so the caller can audit before the change.
 */
export async function bulkAssignTier(
	db: D1Database,
	input: { userIds: string[]; tierId: string | null; dryRun?: boolean },
	actorId: string,
	now = new Date().toISOString(),
): Promise<CreatorTierBulkResult> {
	if (input.tierId === null) throw new CreatorTierError(400, 'tier_required', 'Every account has a tier: choose one');
	const userIds = [...new Set(input.userIds)];
	if (!userIds.length || userIds.length > MAX_BULK_CREATOR_TIER || !userIds.every((id) => USER_ID.test(id))) {
		throw new CreatorTierError(400, 'invalid_users', `userIds: 1 to ${MAX_BULK_CREATOR_TIER} user ids`);
	}
	if (input.tierId !== null && !(await readTier(db, input.tierId))) throw new CreatorTierError(404, 'tier_not_found');
	const current = await readAssignments(db, userIds);
	const result: CreatorTierBulkResult = { changed: [], unchanged: [], skippedSuperAdmin: [] };
	for (const userId of userIds) {
		const previous = current.get(userId) ?? null;
		if (creatorTierOrigin(previous) === 'super_admin') result.skippedSuperAdmin.push(userId);
		else if (input.tierId === null ? !previous : previous?.tierId === input.tierId && previous.source === 'admin') result.unchanged.push(userId);
		else result.changed.push({ userId, previous });
	}
	if (input.dryRun || !result.changed.length) return result;
	const statements = result.changed.map(({ userId }) =>
		input.tierId === null
			? db.prepare('DELETE FROM creator_tier_assignments WHERE user_id = ?').bind(userId)
			: db
					.prepare(
						`INSERT INTO creator_tier_assignments (user_id, tier_id, source, assigned_by, assigned_at) VALUES (?, ?, 'admin', ?, ?)
						 ON CONFLICT (user_id) DO UPDATE SET tier_id = excluded.tier_id, source = excluded.source,
						   assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
					)
					.bind(userId, input.tierId, actorId, now),
	);
	await db.batch(statements);
	return result;
}
