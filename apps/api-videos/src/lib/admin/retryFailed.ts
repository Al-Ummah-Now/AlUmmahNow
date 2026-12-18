/**
 * "Retry all failed" on the admin Jobs page (owner, 2026-12-01: "provide retry all button at top of jobs failed tab").
 *
 * One admin job of kind 'jobs.retry-failed' retries, in queued steps of RETRY_FAILED_STEP, every job that had failed
 * when it was asked for and matches the page's filters (kind, target). Each one goes through the same retryJob the
 * Jobs page's own Retry uses, so its retry budget, run id and live events are the usual ones, and a job that fails
 * again flags the Errors page as before. The request only creates this job; nothing loops in it.
 *
 * Who may retry what is admin-api's decision: it puts the kinds the admin may retry (their permissions for each kind,
 * super-admin-only kinds only for a super admin) in the job's params, and this job never retries another kind.
 * Idempotent: the job's id comes from the dialog's request id, so a double click finds the same job; a step resumes
 * from its cursor, and a job another step already queued is no longer failed and is skipped.
 */
import { RETRY_FAILED_MAX, RETRY_FAILED_TARGET_ID, type AdminJob, type AdminJobKind, type RetryFailedFilter, type RetryFailedProgress, type SearchDb } from '@al-ummah/shared-types';
import { createJob, getJob, retryJob, type JobEnv, type JobOutcome } from './jobs';

export const RETRY_FAILED_KIND = 'jobs.retry-failed' as const;
/** Jobs retried per queued step */
export const RETRY_FAILED_STEP = 50;

export interface RetryFailedParams extends RetryFailedFilter {
	/** The kinds the starting admin may retry (admin-api) */
	kinds: string[];
	/** Only jobs whose last change is at or before this: the failed list as it was asked for, never one failing again since */
	before: string;
	/** The last job of the previous step (created_at, id), newest first */
	cursor?: { createdAt: string; id: string } | null;
	/** The jobs it queued again */
	retried?: string[];
	/** Failed jobs it could not queue again (they stay failed, with their reason) */
	notRetried?: string[];
}

function db(env: JobEnv): SearchDb {
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	return env.SEARCH_DB;
}

/** The WHERE clause of the failed jobs a bulk retry with these params covers. */
function failedWhere(p: Pick<RetryFailedParams, 'kinds' | 'kind' | 'targetKind' | 'targetId'> & { before?: string; cursor?: RetryFailedParams['cursor'] }): { sql: string; args: unknown[] } {
	const kinds = p.kinds.filter((k) => k !== RETRY_FAILED_KIND && (!p.kind || k === p.kind));
	if (!kinds.length) return { sql: '0', args: [] };
	const where = [`status = 'failed'`, `kind IN (${kinds.map(() => '?').join(', ')})`];
	const args: unknown[] = [...kinds];
	if (p.targetKind && p.targetId) {
		where.push('target_kind = ? AND target_id = ?');
		args.push(p.targetKind, p.targetId);
	}
	if (p.before) {
		where.push('updated_at <= ?');
		args.push(p.before);
	}
	if (p.cursor) {
		where.push('(created_at < ? OR (created_at = ? AND id < ?))');
		args.push(p.cursor.createdAt, p.cursor.createdAt, p.cursor.id);
	}
	return { sql: where.join(' AND '), args };
}

/** How many failed jobs a bulk retry with this filter would retry now (the dialog's count). */
export async function countRetryableFailed(env: JobEnv, p: Pick<RetryFailedParams, 'kinds' | 'kind' | 'targetKind' | 'targetId'>): Promise<number> {
	const { sql, args } = failedWhere(p);
	const row = await db(env).prepare(`SELECT COUNT(*) AS n FROM admin_jobs WHERE ${sql}`).bind(...args).first<{ n: number }>();
	return Math.min(Number(row?.n ?? 0), RETRY_FAILED_MAX);
}

/**
 * Queues the bulk retry. `requestId` is the dialog's: the same one again (a double click, a resent request) returns
 * the job it already made instead of a second run.
 */
export async function startRetryFailed(env: JobEnv, input: RetryFailedFilter & { requestId: string; kinds: string[]; actorId: string }): Promise<AdminJob> {
	const params: RetryFailedParams = {
		kinds: input.kinds,
		...(input.kind ? { kind: input.kind } : {}),
		...(input.targetKind && input.targetId ? { targetKind: input.targetKind, targetId: input.targetId } : {}),
		before: new Date().toISOString(),
		cursor: null,
		retried: [],
		notRetried: [],
	};
	return createJob(env, { id: `retry-failed_${input.requestId}`, kind: RETRY_FAILED_KIND, targetKind: 'video', targetId: RETRY_FAILED_TARGET_ID, params: params as unknown as Record<string, unknown>, actorId: input.actorId });
}

/** One step: retries the next RETRY_FAILED_STEP failed jobs, newest first, each through retryJob. */
export async function runRetryFailedStep(env: JobEnv, job: AdminJob): Promise<JobOutcome> {
	const p = job.params as unknown as RetryFailedParams;
	const retried = [...(p.retried ?? [])];
	const notRetried = [...(p.notRetried ?? [])];
	const room = RETRY_FAILED_MAX - retried.length - notRetried.length;
	const { sql, args } = failedWhere(p);
	const { results } = room > 0
		? await db(env).prepare(`SELECT id, created_at FROM admin_jobs WHERE ${sql} ORDER BY created_at DESC, id DESC LIMIT ?`).bind(...args, Math.min(RETRY_FAILED_STEP, room)).all<{ id: string; created_at: string }>()
		: { results: [] as { id: string; created_at: string }[] };
	const rows = results ?? [];
	for (const row of rows) {
		// The Jobs page's own retry: a fresh budget and run; a job no longer failed (another retry got there first) is left alone
		const after = await retryJob(env, row.id);
		if (after?.status === 'queued') retried.push(row.id);
		else if (after?.status === 'failed') notRetried.push(row.id);
	}
	const result = { retried: retried.length, notRetried: notRetried.length };
	const last = rows[rows.length - 1];
	if (rows.length === RETRY_FAILED_STEP && retried.length + notRetried.length < RETRY_FAILED_MAX && last) {
		return { done: false, params: { ...p, cursor: { createdAt: last.created_at, id: last.id }, retried, notRetried } as unknown as Record<string, unknown>, result };
	}
	return { done: true, result: { ...result, retriedIds: retried } };
}

const IN_CHUNK = 90;

/** The bulk retry and where the jobs it retried are now. */
export async function retryFailedProgress(env: JobEnv, id: string): Promise<RetryFailedProgress | null> {
	const job = await getJob(env, id);
	if (!job || job.kind !== (RETRY_FAILED_KIND as AdminJobKind)) return null;
	const p = job.params as unknown as RetryFailedParams;
	const ids = (Array.isArray(job.result?.retriedIds) ? (job.result.retriedIds as string[]) : p.retried) ?? [];
	const counts: Record<string, number> = {};
	for (let i = 0; i < ids.length; i += IN_CHUNK) {
		const chunk = ids.slice(i, i + IN_CHUNK);
		const { results } = await db(env).prepare(`SELECT status, COUNT(*) AS n FROM admin_jobs WHERE id IN (${chunk.map(() => '?').join(', ')}) GROUP BY status`).bind(...chunk).all<{ status: string; n: number }>();
		for (const r of results ?? []) counts[r.status] = (counts[r.status] ?? 0) + Number(r.n);
	}
	const succeeded = counts.succeeded ?? 0;
	const failed = (counts.failed ?? 0) + (counts.cancelled ?? 0);
	return { job, queued: ids.length, succeeded, failed, pending: Math.max(0, ids.length - succeeded - failed) };
}

