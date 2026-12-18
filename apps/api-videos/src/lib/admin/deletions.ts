/**
 * Admin soft deletes: the registry (SEARCH_DB.admin_deletions, migration
 * search/0015) and the scheduled cleanup that purges what is due.
 *
 * Owner rule (2026-11-10): every delete made from the videos admin hides the
 * item at once and keeps it restorable for the restore window (Platform settings → Retention, 30 days by default); then the cleanup purges it.
 * "Delete permanently now" only sets purge_requested_at, so the next run
 * purges it the same way. The cleanup is the one path that hard-deletes admin
 * content (lib/admin/service.ts purgeDeletion).
 *
 *   delete  → item flagged + hidden, row recorded            (status deleted)
 *   promote → purge_requested_at set                          (status queued)
 *   cleanup → due rows: inline purge, or an admin job started (status purging)
 *           → job succeeded → purged_at set                   (status purged)
 *           → job failed    → attempts + 1, retried next run
 *   restore → row removed, item un-hidden (refused once purging)
 */
import {
	ADMIN_DELETION_KINDS,
	deletionStatusOf,
	purgeAfterOf,
	dueClause,
	softDeleteDueRanges,
	type PurgeDue,
	type AdminDeletion,
	type AdminDeletionCleanupRun,
	type AdminDeletionKind,
	type AdminDeletionPage,
	type SearchDb,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { getJob, type JobEnv } from './jobs';

interface DeletionRow {
	kind: string;
	target_id: string;
	parent_id: string | null;
	title: string;
	owner_id: string | null;
	channel_id: string | null;
	deleted_at: string;
	deleted_by: string;
	reason: string | null;
	purge_requested_at: string | null;
	purge_requested_by: string | null;
	purge_started_at: string | null;
	purge_job_id: string | null;
	purged_at: string | null;
	attempts: number;
	last_error: string | null;
}

const COLUMNS =
	'kind, target_id, parent_id, title, owner_id, channel_id, deleted_at, deleted_by, reason, purge_requested_at, purge_requested_by, purge_started_at, purge_job_id, purged_at, attempts, last_error';
/** Rows the cleanup handles per run (each is one purge or one job check). */
export const CLEANUP_BATCH = 50;
const LAST_RUN_KEY = 'admin_deletions:last_run';

export const isDeletionKind = (value: string): value is AdminDeletionKind => (ADMIN_DELETION_KINDS as readonly string[]).includes(value);

export function toDeletion(row: DeletionRow): AdminDeletion {
	const base = {
		kind: row.kind as AdminDeletionKind,
		id: row.target_id,
		parentId: row.parent_id,
		title: row.title ?? '',
		ownerId: row.owner_id,
		channelId: row.channel_id,
		deletedAt: row.deleted_at,
		deletedBy: row.deleted_by,
		reason: row.reason,
		purgeRequestedAt: row.purge_requested_at,
		purgeRequestedBy: row.purge_requested_by,
		purgeAfter: purgeAfterOf(row.deleted_at),
		purgeStartedAt: row.purge_started_at,
		purgedAt: row.purged_at,
		purgeJobId: row.purge_job_id,
		attempts: Number(row.attempts ?? 0),
		lastError: row.last_error,
	};
	return { ...base, status: deletionStatusOf(base) };
}

export interface NewDeletion {
	kind: AdminDeletionKind;
	id: string;
	parentId?: string | null;
	title?: string | null;
	ownerId?: string | null;
	channelId?: string | null;
	deletedBy: string;
	reason?: string | null;
	deletedAt?: string;
}

/** Records a soft delete. A row left by an earlier delete of the same item (restored since) is replaced. */
export async function recordDeletion(db: SearchDb, input: NewDeletion): Promise<AdminDeletion> {
	const at = input.deletedAt ?? new Date().toISOString();
	const reason = input.reason?.trim() ? input.reason.trim().slice(0, 1000) : null;
	await db
		.prepare(
			`INSERT OR REPLACE INTO admin_deletions (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 0, NULL)`,
		)
		.bind(input.kind, input.id, input.parentId ?? null, (input.title ?? '').slice(0, 300), input.ownerId ?? null, input.channelId ?? null, at, input.deletedBy, reason)
		.run();
	return (await getDeletion(db, input.kind, input.id))!;
}

export async function getDeletion(db: SearchDb, kind: AdminDeletionKind, id: string): Promise<AdminDeletion | null> {
	const row = await db.prepare(`SELECT ${COLUMNS} FROM admin_deletions WHERE kind = ? AND target_id = ?`).bind(kind, id).first<DeletionRow>();
	return row ? toDeletion(row) : null;
}

/** The pending (not yet purged) deletion of an item, if any. */
export async function pendingDeletion(db: SearchDb, kind: AdminDeletionKind, id: string): Promise<AdminDeletion | null> {
	const found = await getDeletion(db, kind, id);
	return found && !found.purgedAt ? found : null;
}

/** "Recently deleted": pending deletions, newest first. Cursor = `<deleted_at>|<target_id>`. */
export async function listDeletions(db: SearchDb, query: { kind?: AdminDeletionKind; cursor?: string | null; pageSize?: number }): Promise<AdminDeletionPage> {
	const pageSize = Math.min(Math.max(query.pageSize ?? 20, 1), 100);
	const where = ['purged_at IS NULL'];
	const args: unknown[] = [];
	if (query.kind) {
		where.push('kind = ?');
		args.push(query.kind);
	}
	if (query.cursor) {
		const split = query.cursor.lastIndexOf('|');
		if (split > 0) {
			where.push('(deleted_at < ? OR (deleted_at = ? AND target_id < ?))');
			const at = query.cursor.slice(0, split);
			args.push(at, at, query.cursor.slice(split + 1));
		}
	}
	const { results } = await db
		.prepare(`SELECT ${COLUMNS} FROM admin_deletions WHERE ${where.join(' AND ')} ORDER BY deleted_at DESC, target_id DESC LIMIT ?`)
		.bind(...args, pageSize + 1)
		.all<DeletionRow>();
	const rows = results ?? [];
	const items = rows.slice(0, pageSize).map(toDeletion);
	const last = items[items.length - 1];
	return {
		items,
		nextCursor: rows.length > pageSize && last ? `${last.deletedAt}|${last.id}` : null,
		lastRun: await readLastRun(db),
	};
}

/** Restore: the row goes (the audit log in admin-api keeps the history). */
export async function removeDeletion(db: SearchDb, kind: AdminDeletionKind, id: string): Promise<void> {
	await db.prepare('DELETE FROM admin_deletions WHERE kind = ? AND target_id = ? AND purged_at IS NULL').bind(kind, id).run();
}

/** "Delete permanently now": queues the item for the next cleanup run. Idempotent. */
export async function requestPurge(db: SearchDb, kind: AdminDeletionKind, id: string, actorId: string, at = new Date().toISOString()): Promise<void> {
	await db
		.prepare('UPDATE admin_deletions SET purge_requested_at = COALESCE(purge_requested_at, ?), purge_requested_by = COALESCE(purge_requested_by, ?) WHERE kind = ? AND target_id = ? AND purged_at IS NULL')
		.bind(at, actorId, kind, id)
		.run();
}

/** Rows the cleanup must act on: purging (a job to check), queued by an admin, or past the restore window (Platform settings → Retention). */
export async function dueDeletions(db: SearchDb, now: number, limit = CLEANUP_BATCH, due: PurgeDue = softDeleteDueRanges(now)): Promise<AdminDeletion[]> {
	// Each item past the window it was deleted under (an item deleted before a shortening keeps the longer one)
	const at = dueClause('deleted_at', due);
	const { results } = await db
		.prepare(
			`SELECT ${COLUMNS} FROM admin_deletions
			 WHERE purged_at IS NULL AND (purge_started_at IS NOT NULL OR purge_requested_at IS NOT NULL OR ${at.sql})
			 ORDER BY COALESCE(purge_requested_at, deleted_at) ASC LIMIT ?`,
		)
		.bind(...at.binds, limit)
		.all<DeletionRow>();
	return (results ?? []).map(toDeletion);
}

type DeletionField = 'purge_started_at' | 'purge_job_id' | 'purged_at' | 'last_error' | 'attempts';

/** Updates the row; `when` adds conditions (the row as this pass expects it). True when the row changed. */
async function update(db: SearchDb, d: AdminDeletion, fields: Partial<Record<DeletionField, unknown>>, when: { sql: string; binds: unknown[] } = { sql: '', binds: [] }): Promise<boolean> {
	const entries = Object.entries(fields);
	const out = await db
		.prepare(`UPDATE admin_deletions SET ${entries.map(([k]) => `${k} = ?`).join(', ')} WHERE kind = ? AND target_id = ?${when.sql}`)
		.bind(...entries.map(([, v]) => v), d.kind, d.id, ...when.binds)
		.run();
	return Number((out as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) > 0;
}

/** A retry's start: `now`, or 1 ms after the one it replaces, so the compare-and-set always changes the row. */
function nextStart(previous: string, now: number): string {
	return new Date(Math.max(now, Date.parse(previous) + 1)).toISOString();
}

/** What purging one item did: finished inline, started a job, or nothing to purge (the item is gone or was restored). */
export type PurgeOutcome = { state: 'purged' } | { state: 'started'; jobId: string } | { state: 'skipped'; reason: string };
export type Purger = (deletion: AdminDeletion) => Promise<PurgeOutcome>;

/** The last cleanup pass (any path: the purge job or the safety net), null when none ran or it cannot be read. */
export async function lastDeletionCleanup(env: { SEARCH_DB?: unknown }): Promise<AdminDeletionCleanupRun | null> {
	return env.SEARCH_DB ? readLastRun(env.SEARCH_DB as SearchDb) : null;
}

async function readLastRun(db: SearchDb): Promise<AdminDeletionCleanupRun | null> {
	try {
		const row = await db.prepare('SELECT value FROM search_meta WHERE key = ?').bind(LAST_RUN_KEY).first<{ value: string }>();
		return row ? (JSON.parse(row.value) as AdminDeletionCleanupRun) : null;
	} catch {
		return null;
	}
}

async function writeLastRun(db: SearchDb, run: AdminDeletionCleanupRun): Promise<void> {
	await db
		.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
		.bind(LAST_RUN_KEY, JSON.stringify(run), Date.now())
		.run();
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

/**
 * One cleanup step for one row: check its running purge job, or start the
 * purge. Never throws: a failure is recorded on the row (attempts,
 * last_error) and retried by the next run.
 */
async function processDeletion(env: JobEnv, db: SearchDb, d: AdminDeletion, purge: Purger, now: number, run: AdminDeletionCleanupRun): Promise<void> {
	let startedAt: string | null = null;
	try {
		if (d.purgeJobId) {
			// A purge job is running: finish the row when it succeeded, start over when it failed
			const job = await getJob(env, d.purgeJobId);
			const sameJob = { sql: ' AND purged_at IS NULL AND purge_job_id = ?', binds: [d.purgeJobId] };
			if (job?.status === 'succeeded') {
				if (await update(db, d, { purged_at: new Date(now).toISOString(), last_error: null }, sameJob)) run.purged++;
			} else if (!job || job.status === 'failed') {
				if (await update(db, d, { purge_job_id: null, attempts: d.attempts + 1, last_error: job?.lastError ?? 'purge job missing' }, sameJob)) {
					run.failed++;
					logger.warn('[DeletionCleanup] Purge job failed; retried next run', { kind: d.kind, id: d.id, jobId: d.purgeJobId, attempts: d.attempts + 1 });
				}
			}
			return;
		}
		// Claim the row before purging it, in one compare-and-set on purge_started_at: a first start only while nobody
		// started it (a creator's "Delete permanently now" and a cleanup pass may meet here); a retry moves it to a
		// strictly newer time, so of two passes that read the same row only one changes it
		startedAt = d.purgeStartedAt ? nextStart(d.purgeStartedAt, now) : new Date(now).toISOString();
		const claimed = d.purgeStartedAt
			? await update(db, d, { purge_started_at: startedAt }, { sql: ' AND purged_at IS NULL AND purge_job_id IS NULL AND purge_started_at = ?', binds: [d.purgeStartedAt] })
			: await update(db, d, { purge_started_at: startedAt }, { sql: ' AND purged_at IS NULL AND purge_job_id IS NULL AND purge_started_at IS NULL', binds: [] });
		if (!claimed) return;
		// Every later write is this claim's own: fenced on the start it wrote
		const mine = { sql: ' AND purged_at IS NULL AND purge_started_at = ?', binds: [startedAt] };
		const outcome = await purge({ ...d, purgeStartedAt: startedAt });
		if (outcome.state === 'started') {
			if (await update(db, d, { purge_job_id: outcome.jobId }, { sql: `${mine.sql} AND purge_job_id IS NULL`, binds: mine.binds })) run.started++;
			else logger.warn('[DeletionCleanup] Row taken over while its purge job started', { kind: d.kind, id: d.id, jobId: outcome.jobId });
		} else if (await update(db, d, { purged_at: new Date(now).toISOString(), last_error: outcome.state === 'skipped' ? outcome.reason : null }, mine)) {
			if (outcome.state === 'purged') run.purged++;
			else run.skipped++;
		}
	} catch (error) {
		run.failed++;
		// Recorded on this claim's row only (or the row as read when the claim itself failed)
		const fence = startedAt ? { sql: ' AND purged_at IS NULL AND purge_started_at = ?', binds: [startedAt] } : { sql: ' AND purged_at IS NULL AND purge_started_at IS ?', binds: [d.purgeStartedAt] };
		await update(db, d, { attempts: d.attempts + 1, last_error: errorText(error) }, fence).catch(() => undefined);
		logger.error('[DeletionCleanup] Purge failed; retried next run', { kind: d.kind, id: d.id, attempts: d.attempts + 1, error: errorText(error) });
	}
}

const LEASE_KEY = 'admin_deletions:lease';
/** One cleanup pass at a time (the purge job, the safety net): a holder that stopped loses the lease after this long. */
export const DELETION_LEASE_MS = 15 * 60_000;

/**
 * Runs `fn` while holding the deletion cleanup lease (search_meta, one conditional upsert: taken only when free or
 * expired), and gives it back after. `fn` gets renew(): it moves the lease on (true) or finds it lost (false); a pass
 * renews before each row. Null when another pass holds it.
 */
export async function withDeletionLease<T>(env: { SEARCH_DB?: unknown }, holder: string, fn: (renew: () => Promise<boolean>) => Promise<T>, now = Date.now()): Promise<T | null> {
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (!db) return fn(async () => true);
	const origin = Date.now();
	const at = () => now + (Date.now() - origin);
	const taken = await db
		.prepare(
			`INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE search_meta.updated_at <= ?`,
		)
		.bind(LEASE_KEY, holder, now, now - DELETION_LEASE_MS)
		.run();
	if (Number((taken as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) !== 1) return null;
	const renew = async (): Promise<boolean> => {
		const out = await db.prepare('UPDATE search_meta SET updated_at = ? WHERE key = ? AND value = ?').bind(at(), LEASE_KEY, holder).run();
		return Number((out as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) === 1;
	};
	try {
		return await fn(renew);
	} finally {
		await db
			.prepare('DELETE FROM search_meta WHERE key = ? AND value = ?')
			.bind(LEASE_KEY, holder)
			.run()
			.catch((error: unknown) => logger.warn('[DeletionCleanup] Lease not given back; it expires', { holder, error: errorText(error) }));
	}
}

/**
 * "Delete permanently now" for a creator (lib/videoTrash.ts): queues the row
 * like requestPurge, then starts its purge at once instead of waiting for the
 * next hourly run. A failed start is left queued, so the cleanup retries it.
 */
export async function purgeDeletionNow(
	env: JobEnv & { SEARCH_DB?: SearchDb },
	kind: AdminDeletionKind,
	id: string,
	actorId: string,
	purge: Purger,
	now = Date.now(),
): Promise<AdminDeletion | null> {
	const db = env.SEARCH_DB;
	if (!db) return null;
	await requestPurge(db, kind, id, actorId, new Date(now).toISOString());
	const d = await pendingDeletion(db, kind, id);
	if (!d) return null;
	const run: AdminDeletionCleanupRun = { at: new Date(now).toISOString(), due: 1, purged: 0, started: 0, failed: 0, skipped: 0 };
	if (!d.purgeStartedAt) await processDeletion(env, db, d, purge, now, run);
	return getDeletion(db, kind, id);
}

/**
 * One cleanup run (hourly cron). Idempotent and safe to retry: each purge step
 * is idempotent, a row is marked purged only after its purge finished, and a
 * failed purge is retried on the next run (attempts, last_error).
 */
export async function runDeletionCleanup(
	env: JobEnv & { SEARCH_DB?: SearchDb },
	purge: Purger,
	opts: { now?: number; limit?: number; keepGoing?: () => Promise<boolean> } = {},
): Promise<AdminDeletionCleanupRun> {
	const db = env.SEARCH_DB;
	const now = opts.now ?? Date.now();
	const run: AdminDeletionCleanupRun = { at: new Date(now).toISOString(), due: 0, purged: 0, started: 0, failed: 0, skipped: 0 };
	if (!db) return run;
	const due = await dueDeletions(db, now, opts.limit);
	run.due = due.length;
	for (const d of due) {
		// The lease holder renews before each row; one that lost the lease stops, so two passes never overlap
		if (opts.keepGoing && !(await opts.keepGoing())) {
			logger.warn('[DeletionCleanup] Lease lost; the rest waits for the next pass', { left: due.length - due.indexOf(d) });
			break;
		}
		await processDeletion(env, db, d, purge, now, run);
	}
	await writeLastRun(db, run).catch((error) => logger.warn('[DeletionCleanup] Could not save the run summary', { error: errorText(error) }));
	if (run.due > 0) logger.info('[DeletionCleanup] Run finished', { ...run, metric: 'admin_deletions_cleanup' });
	return run;
}
