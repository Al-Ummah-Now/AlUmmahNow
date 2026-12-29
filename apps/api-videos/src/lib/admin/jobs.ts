/**
 * Admin jobs: heavy admin actions run from the admin-jobs queue, never inside
 * the request (owner rule: async, queued, retried, failures flag the admin).
 *
 *   request  → quick single-record change + createJob() → 202 with the job
 *   consumer → runs the job (idempotent) → succeeded
 *            → throws → retried with backoff (status 'retrying', last_error)
 *            → last attempt fails → status 'failed' and the message goes to
 *              the DLQ (the processor stores it in dead_letters)
 *   admin    → sees "failed — Retry" on the item and in the failed-jobs list;
 *              retryJob() queues it again with a fresh retry budget;
 *              cancelJob() stops a job that has not finished (it runs again only through Retry).
 *
 * Rows live in SEARCH_DB.admin_jobs (migration search/0006); next_run_at and the per-job log
 * (admin_job_log, the newest ADMIN_JOB_LOG_LIMIT lines) come from search/0071 (TA-8: the Jobs page shows
 * attempts n/max, the next retry and what happened). Log writes never fail or stall the job.
 */
import { z } from 'zod';
import { RecordId } from '../../validation/identifiers';
import { ADMIN_JOB_LOG_LIMIT, ADMIN_JOB_MAX_RETRIES, ADMIN_JOB_UNCANCELLABLE_KINDS, collectPersonIds, type AdminJobLogEntry, type AdminJobLogEvent, ERASED_USER_ID, isSuperAdminOnlyJob, MessageType, OTHER_RUN_NOTE, publishAdminLiveFor, SUPER_ADMIN_ACTION_JOB_KINDS, SUPER_ADMIN_ONLY_JOB_KINDS, type AdminLiveEnv, type AdminJob, type AdminJobKind, type AdminJobStatus, type AdminJobTarget } from '@al-ummah/shared-types';
import { reportNeedsAction, withStorageRetry, type ErrorReporterEnv, type SearchDb } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { PartTaken } from '../privacy/erase-targets';

export interface JobQueue {
	send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown>;
}

export interface JobEnv extends AdminLiveEnv {
	SEARCH_DB?: SearchDb;
	ADMIN_JOBS_QUEUE?: JobQueue;
	/** Run-account erasures (#887): their own queue, consumed with a concurrency cap */
	RUN_ERASE_QUEUE?: JobQueue;
}

/** Job kinds that run on RUN_ERASE_QUEUE when it is bound. */
const RUN_ERASE_KINDS = new Set<string>(['user.erase-run']);

/** The queue a job's deliveries go to. */
export function jobQueueFor(env: JobEnv, kind: string): JobQueue | undefined {
	return RUN_ERASE_KINDS.has(kind) && env.RUN_ERASE_QUEUE ? env.RUN_ERASE_QUEUE : env.ADMIN_JOBS_QUEUE;
}

/** What a job handler returns: done, or another step to queue (resumable work); `delaySeconds` waits before
 *  that step runs (e.g. until a video finished processing); `note` is why it waits (shown as the job's reason; null clears it).
 *  `retryError` uses the failure and backoff path with the progress the handler made on this attempt.
 *  `later`: not this delivery's to do (another one may be at work): the same delivery again after so many seconds, unless the
 *  job has moved on by then. The job keeps its current progress; `note` is why, shown until it runs again. A handler that
 *  throws PartTaken (lib/privacy/erase-targets.ts) gets this answer.
 *  The handler gets the job as it was before this delivery: status 'running' means the delivery before it was cut off
 *  mid-step (killed by a runtime limit, or lost), so a handler can leave out the work that may have killed it. */
export type JobOutcome =
	| { dependencyFailed: string; params: Record<string, unknown>; result: Record<string, unknown> }
	| { retryError: string; params: Record<string, unknown>; result: Record<string, unknown> }
	| { later: number; note?: string } | { done: true; result?: Record<string, unknown> } | { done: false; params: Record<string, unknown>; result?: Record<string, unknown>; delaySeconds?: number; note?: string | null };
/** `claim`: the queue message at work, the same on each of its tries and after a 'later'. No two of them run at once. */
export type JobHandler = (env: unknown, job: AdminJob & { claim?: string }) => Promise<JobOutcome>;

/** How often a job that waits for another run of itself looks again: that run may end long before its mark runs out. */
const OTHER_RUN_SECONDS = 600;
/** Not a failure, so not one of the job's tries. The time in it is when the job goes on at the latest (admin-web reads it: jobs.otherRun). */
function afterOtherRun({ until }: PartTaken): JobOutcome {
	const left = Math.ceil((until.getTime() - Date.now()) / 1000) + 1;
	return { later: Math.max(5, Math.min(OTHER_RUN_SECONDS, left)), note: `${OTHER_RUN_NOTE}${until.toISOString()}` };
}

interface JobRow {
	id: string;
	kind: string;
	target_kind: string;
	target_id: string;
	params: string;
	status: string;
	attempts: number;
	last_error: string | null;
	result: string | null;
	actor_id: string;
	created_at: string;
	updated_at: string;
	finished_at: string | null;
	next_run_at?: string | null;
	run_id?: string | null;
	resends?: number;
}

const COLUMNS = 'id, kind, target_kind, target_id, params, status, attempts, last_error, result, actor_id, created_at, updated_at, finished_at, next_run_at, run_id, resends';
const INSERT_COLUMNS = 'id, kind, target_kind, target_id, params, status, attempts, last_error, result, actor_id, created_at, updated_at, finished_at, run_id, next_run_at';
/** Deliveries a run gets: the first plus the queue's max_retries. */
export const ADMIN_JOB_MAX_ATTEMPTS = ADMIN_JOB_MAX_RETRIES + 1;

/**
 * Kinds whose last failure raises an Errors page item of their own (index.ts's onFailed, the transcode
 * actions here, or the handler itself on its last attempt). Every other kind gets flagAdminJobFailed's item.
 */
const FLAGS_OWN_FAILURE = (kind: string): boolean =>
	kind === 'card.publish' ||
	kind === 'discovery.rank' ||
	kind === 'help.sync' ||
	kind === 'analytics.lake-rebuild' ||
	kind === 'user.erase-media' ||
	kind === 'import.attach' ||
	kind === 'import.source-sync' ||
	kind === 'import.takeout-match' ||
	kind === 'csam.contain' ||
	kind === 'downloads.revoke' ||
	kind.startsWith('billing.') ||
	kind.startsWith('support.') ||
	kind.startsWith('media.transcode-');

/**
 * Kinds the Errors page never retries: only super admins may run them again (shared-types
 * SUPER_ADMIN_ACTION_JOB_KINDS, the list admin-api's content router and admin-web use for the Jobs page).
 * Their item links to the job instead.
 */
export const ERRORS_RETRY_SUPER_ADMIN_KINDS: ReadonlySet<string> = new Set(SUPER_ADMIN_ACTION_JOB_KINDS);

export const adminJobFailedKey = (jobId: string) => `admin-job:${jobId}`.slice(0, 160);

/**
 * A job that failed for good, of a kind with no Errors page item of its own: one item with the reason,
 * a link to the job, and a Retry that starts it again (POST /internal/admin/jobs/retry, the permissions
 * of the job's kind, admin-api lib/errors-actions.ts). Returns false for kinds that flag themselves.
 */
export function flagAdminJobFailed(env: unknown, job: Pick<AdminJob, 'id' | 'kind' | 'targetKind' | 'targetId'>, error: string): boolean {
	if (FLAGS_OWN_FAILURE(job.kind)) return false;
	const retryable = !ERRORS_RETRY_SUPER_ADMIN_KINDS.has(job.kind);
	reportNeedsAction('api-videos', env as ErrorReporterEnv, undefined, {
		key: adminJobFailedKey(job.id),
		source: 'admin-job',
		title: `Admin job failed: ${job.kind}`,
		message: error.slice(0, 500),
		itemType: 'admin-job',
		itemId: job.id,
		itemUrl: `/jobs/${encodeURIComponent(job.id)}`,
		...(retryable ? { retry: { kind: 'service' as const, service: 'api-videos', path: '/internal/admin/jobs/retry', body: { jobId: job.id, kind: job.kind } }, retryLabel: 'Retry job' } : {}),
		extra: { jobId: job.id, kind: job.kind, targetKind: job.targetKind, attempts: ADMIN_JOB_MAX_ATTEMPTS },
	});
	return true;
}
/** Statuses a job never leaves by itself. */
const FINISHED = new Set<string>(['succeeded', 'failed', 'cancelled']);
const now = () => new Date().toISOString();

function parse(value: string | null): Record<string, unknown> | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(value);
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

export function toJob(row: JobRow): AdminJob {
	return {
		id: row.id,
		kind: row.kind as AdminJobKind,
		targetKind: row.target_kind as AdminJobTarget,
		targetId: row.target_id,
		params: parse(row.params) ?? {},
		status: row.status as AdminJobStatus,
		attempts: Number(row.attempts) || 0,
		maxAttempts: ADMIN_JOB_MAX_ATTEMPTS,
		nextRunAt: row.next_run_at ?? null,
		lastError: row.last_error,
		result: parse(row.result),
		actorId: row.actor_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		finishedAt: row.finished_at,
	};
}

function db(env: JobEnv): SearchDb {
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	return env.SEARCH_DB;
}

export async function getJob(env: JobEnv, id: string): Promise<AdminJob | null> {
	const row = await readRow(env, id);
	return row ? toJob(row) : null;
}

const readRow = (env: JobEnv, id: string) => db(env).prepare(`SELECT ${COLUMNS} FROM admin_jobs WHERE id = ?`).bind(id).first<JobRow>();

interface LogRow { at: string; event: string; attempt: number | null; error: string | null; delay_seconds: number | null; retried: number | null; actor_id?: string | null; actor_name?: string | null }

/** The job's log, oldest first. */
export async function readJobLog(env: JobEnv, id: string): Promise<AdminJobLogEntry[]> {
	const { results } = await db(env)
		.prepare(`SELECT at, event, attempt, error, delay_seconds, retried, actor_id, actor_name FROM (SELECT * FROM admin_job_log WHERE job_id = ? ORDER BY id DESC LIMIT ${ADMIN_JOB_LOG_LIMIT}) ORDER BY id`)
		.bind(id)
		.all<LogRow>();
	return (results ?? []).map((r) => ({
		at: r.at,
		event: r.event as AdminJobLogEvent,
		...(r.attempt != null ? { attempt: Number(r.attempt) } : {}),
		...(r.error ? { error: r.error } : {}),
		...(r.delay_seconds != null ? { delaySeconds: Number(r.delay_seconds) } : {}),
		...(r.retried ? { retried: true } : {}),
		...(r.actor_id ? { by: { id: r.actor_id, name: r.actor_name ?? null } } : {}),
	}));
}

/** The job with its log (GET /jobs/:id). */
export async function getJobWithLog(env: JobEnv, id: string): Promise<AdminJob | null> {
	const job = await getJob(env, id);
	return job ? { ...job, log: await readJobLog(env, id).catch(() => []) } : null;
}

/** Adds a log line and drops the oldest past the limit. Never throws: the log never fails the job. */
async function log(env: JobEnv, jobId: string, entry: Omit<AdminJobLogEntry, 'at'>): Promise<void> {
	try {
		const store = db(env);
		await store.batch([
			store
				.prepare(
					entry.by
						? 'INSERT INTO admin_job_log (job_id, at, event, attempt, error, delay_seconds, retried, actor_id, actor_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
						: 'INSERT INTO admin_job_log (job_id, at, event, attempt, error, delay_seconds, retried) VALUES (?, ?, ?, ?, ?, ?, ?)',
				)
				.bind(
					jobId,
					now(),
					entry.event,
					entry.attempt ?? null,
					entry.error ? entry.error.slice(0, 2000) : null,
					entry.delaySeconds ?? null,
					entry.retried ? 1 : 0,
					...(entry.by ? [entry.by.id.slice(0, 64), entry.by.name ? entry.by.name.slice(0, 200) : null] : []),
				),
			store
				.prepare(`DELETE FROM admin_job_log WHERE job_id = ?1 AND id <= (SELECT id FROM admin_job_log WHERE job_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ${ADMIN_JOB_LOG_LIMIT})`)
				.bind(jobId),
		]);
	} catch (error) {
		logger.warn('[AdminJobs] Could not write the job log', { jobId, event: entry.event, error: error instanceof Error ? error.message : String(error) });
	}
}

const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

type JobListQuery = { status?: string; kind?: string; targetKind?: string; targetId?: string; limit?: number; shown?: 'all' | 'admins'; cursor?: string };

/** A page's cursor: the last row's created_at and id (newest first), so the next page starts after it. */
export const jobCursor = (job: { createdAt: string; id: string }): string => `${job.createdAt}~${job.id}`;
function parseJobCursor(raw: string | undefined): { createdAt: string; id: string } | null {
	if (!raw) return null;
	const at = raw.lastIndexOf('~');
	if (at <= 0) return null;
	const createdAt = raw.slice(0, at);
	const id = raw.slice(at + 1);
	return !Number.isNaN(Date.parse(createdAt)) && /^[\w-]{1,80}$/.test(id) ? { createdAt, id } : null;
}

export async function listJobs(env: JobEnv, query: JobListQuery): Promise<AdminJob[]> {
	return (await listJobsPage(env, query)).items;
}

/** One page of the admin jobs, newest first, with the cursor of the next (null on the last). */
export async function listJobsPage(env: JobEnv, query: JobListQuery): Promise<{ items: AdminJob[]; nextCursor: string | null }> {
	const where: string[] = [];
	const args: unknown[] = [];
	// An admin's list: not the jobs only super admins see
	if (query.shown === 'admins') where.push(`kind NOT IN (${SUPER_ADMIN_ONLY_JOB_KINDS.map(() => '?').join(', ')})`), args.push(...SUPER_ADMIN_ONLY_JOB_KINDS);
	if (query.status) {
		where.push('status = ?');
		args.push(query.status);
	}
	if (query.kind) {
		where.push('kind = ?');
		args.push(query.kind);
	}
	if (query.targetKind && query.targetId) {
		where.push('target_kind = ? AND target_id = ?');
		args.push(query.targetKind, query.targetId);
	}
	const after = parseJobCursor(query.cursor);
	if (after) {
		where.push('(created_at < ? OR (created_at = ? AND id < ?))');
		args.push(after.createdAt, after.createdAt, after.id);
	}
	// The route refuses more than 100 (zod); one more row says whether a next page exists
	const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
	const { results } = await db(env)
		.prepare(`SELECT ${COLUMNS} FROM admin_jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`)
		.bind(...args, limit + 1)
		.all<JobRow>();
	const rows = (results ?? []).map(toJob);
	const items = rows.slice(0, limit);
	return { items, nextCursor: rows.length > limit && items.length ? jobCursor(items[items.length - 1]) : null };
}

type JobTarget = Pick<AdminJob, 'kind' | 'targetKind' | 'targetId'>;

async function findActiveJob(env: JobEnv, target: JobTarget): Promise<AdminJob | null> {
	const row = await db(env)
		.prepare(`SELECT ${COLUMNS} FROM admin_jobs WHERE kind = ? AND target_kind = ? AND target_id = ?
			AND status IN ('queued', 'running', 'retrying') ORDER BY created_at DESC, id DESC LIMIT 1`)
		.bind(target.kind, target.targetKind, target.targetId)
		.first<JobRow>();
	return row ? toJob(row) : null;
}

/** A retried job keeps its creation time, so it can predate newer finished siblings. */
export async function currentJob(env: JobEnv, target: JobTarget): Promise<AdminJob | null> {
	return await findActiveJob(env, target) ?? (await listJobs(env, { ...target, limit: 1 }))[0] ?? null;
}

export async function countJobs(env: JobEnv, status: AdminJobStatus, shown: 'all' | 'admins' = 'all'): Promise<number> {
	const hide = shown === 'admins' ? ` AND kind NOT IN (${SUPER_ADMIN_ONLY_JOB_KINDS.map(() => '?').join(', ')})` : '';
	const row = await db(env).prepare(`SELECT COUNT(*) AS n FROM admin_jobs WHERE status = ?${hide}`).bind(status, ...(hide ? SUPER_ADMIN_ONLY_JOB_KINDS : [])).first<{ n: number }>();
	return Number(row?.n ?? 0);
}

type JobRef = Pick<AdminJob, 'id' | 'kind' | 'targetKind' | 'targetId'>;

/**
 * The admin:jobs live event of a status change (docs/admin/LIVE_OPS.md): a hint, pages refetch the job. Not what it
 * is about (no page reads that). A job only super admins see goes on admin:restricted.
 */
export function jobLiveEvent(job: JobRef, status: AdminJobStatus, attempts?: number) {
	return { kind: 'job', key: `job:${job.id}`, id: job.id, jobKind: job.kind, status, ...(attempts !== undefined ? { attempts } : {}) };
}

type StatusFields = Partial<{ status: AdminJobStatus; attempts: number; last_error: string | null; result: string | null; params: string; finished_at: string | null; target_id: string; next_run_at: string | null; run_id: string; resends: number }>;

/**
 * Writes the job's fields. The consumer's writes pass `unlessCancelled`: an admin's Cancel wins over a
 * delivery already in flight. Returns whether the row changed.
 */
async function setStatus(env: JobEnv, job: JobRef, fields: StatusFields, opts: { unlessCancelled?: boolean; ifStatus?: AdminJobStatus; ifUpdatedAt?: string; ifRunId?: string } = {}): Promise<boolean> {
	const entries = Object.entries(fields);
	const condition = (opts.ifStatus ? ' AND status = ?' : opts.unlessCancelled ? " AND status != 'cancelled'" : '') + (opts.ifUpdatedAt !== undefined ? ' AND updated_at = ?' : '') + (opts.ifRunId ? ' AND run_id = ?' : '');
	// Every write moves updated_at forward, even within the same millisecond: deliveries with `ifUnmovedSince` and the
	// claim below tell "moved on" by it, so it must never come back to a value a delivery carries
	const at = now();
	const out = await db(env)
		.prepare(`UPDATE admin_jobs SET ${entries.map(([k]) => `${k} = ?`).join(', ')}, updated_at = CASE WHEN ? > updated_at THEN ? ELSE strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds') END WHERE id = ?${condition}`)
		.bind(...entries.map(([, v]) => v), at, at, job.id, ...(opts.ifStatus ? [opts.ifStatus] : []), ...(opts.ifUpdatedAt !== undefined ? [opts.ifUpdatedAt] : []), ...(opts.ifRunId ? [opts.ifRunId] : []))
		.run();
	const changed = condition ? Number((out as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 1) > 0 : true;
	// Never throws, gives up after a few seconds: a live update never fails or stalls the job
	if (changed && fields.status) await publishAdminLiveFor(env, 'jobs', isSuperAdminOnlyJob(job.kind), jobLiveEvent(job, fields.status, fields.attempts));
	return changed;
}

/** A delivery of the job's run `runId` (messages from before a Cancel carry an older one). */
const message = (jobId: string, runId: string | null, ifUnmovedSince?: string, claim?: string) => ({ id: crypto.randomUUID(), type: MessageType.AdminJob, payload: { jobId, ...(runId ? { runId } : {}), ...(ifUnmovedSince ? { ifUnmovedSince } : {}), ...(claim ? { claim } : {}) }, timestamp: Date.now() });

/** Queues the job's next run; when the queue refuses, the job is marked failed so the admin sees it and can retry. */
async function enqueue(env: JobEnv, job: AdminJob, runId: string, delaySeconds?: number): Promise<AdminJob> {
	try {
		const queue = jobQueueFor(env, job.kind);
		if (!queue) throw new Error('ADMIN_JOBS_QUEUE is not bound');
		await queue.send(message(job.id, runId), delaySeconds ? { delaySeconds } : undefined);
		return job;
	} catch (error) {
		const reason = `Could not queue the job: ${error instanceof Error ? error.message : String(error)}`;
		logger.error('[AdminJobs] Enqueue failed', { alert: 'admin_job_failed', jobId: job.id, kind: job.kind, error: reason });
		await setStatus(env, job, { status: 'failed', last_error: reason, finished_at: now(), next_run_at: null });
		await log(env, job.id, { event: 'failed', error: reason });
		return { ...job, status: 'failed', lastError: reason, nextRunAt: null };
	}
}

export async function createJob(env: JobEnv, input: { id?: string; kind: AdminJobKind; targetKind: AdminJobTarget; targetId: string; params?: Record<string, unknown>; actorId: string; delaySeconds?: number }): Promise<AdminJob> {
	const at = now();
	const job: AdminJob = {
		id: input.id ?? crypto.randomUUID(),
		kind: input.kind,
		targetKind: input.targetKind,
		targetId: input.targetId,
		params: input.params ?? {},
		status: 'queued',
		attempts: 0,
		maxAttempts: ADMIN_JOB_MAX_ATTEMPTS,
		nextRunAt: input.delaySeconds ? later(input.delaySeconds) : null,
		lastError: null,
		result: null,
		actorId: input.actorId,
		createdAt: at,
		updatedAt: at,
		finishedAt: null,
	};
	const store = db(env);
	const runId = crypto.randomUUID();
	const inserted = await store
		.prepare(`INSERT INTO admin_jobs (${INSERT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
		.bind(job.id, job.kind, job.targetKind, job.targetId, JSON.stringify(job.params), job.status, 0, null, null, job.actorId, at, at, null, runId, job.nextRunAt)
		.run();
	if (input.id !== undefined && Number((inserted as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) === 0) {
		const existing = await getJob(env, job.id);
		if (!existing || existing.kind !== job.kind || existing.actorId !== job.actorId || existing.targetId !== job.targetId) {
			throw new Error('Job ID belongs to another operation');
		}
		return existing;
	}
	// Who the job names, so an account erasure finds its jobs without a scan (#1253)
	const links = jobUserIds(job).map((userId) => store.prepare('INSERT OR IGNORE INTO admin_job_users (user_id, job_id) VALUES (?, ?)').bind(userId, job.id));
	if (links.length) await store.batch(links);
	await log(env, job.id, { event: 'queued' });
	await publishAdminLiveFor(env, 'jobs', isSuperAdminOnlyJob(job.kind), jobLiveEvent(job, 'queued'));
	return enqueue(env, job, runId, input.delaySeconds);
}

/** A write refused by a unique index (D1 and SQLite both say so in the message). */
export function isUniqueViolation(error: unknown): boolean {
	return /UNIQUE constraint failed/i.test(error instanceof Error ? error.message : String(error));
}

/**
 * Create a job unless one is already active on its target, and say which happened. The active check reads
 * first (the common case, no failed write). Two creators racing past it both insert: the kinds with one
 * active run per target (search migration 0156: the index rebuilds) refuse the second insert, and its
 * creator gets the run that won.
 */
export async function createExclusiveJob(
	env: JobEnv,
	input: Parameters<typeof createJob>[1],
): Promise<{ job: AdminJob; existing: boolean }> {
	const running = await findActiveJob(env, input);
	if (running) return { job: running, existing: true };
	try {
		return { job: await createJob(env, input), existing: false };
	} catch (error) {
		if (!isUniqueViolation(error)) throw error;
		const winner = await findActiveJob(env, input);
		if (!winner) throw error;
		logger.debug('[AdminJobs] Another run started first; returning it', { kind: input.kind, targetId: input.targetId, jobId: winner.id });
		return { job: winner, existing: true };
	}
}

/**
 * The accounts a job names: its actor, its target when that is a user, and user ids in its params.
 * Accounts only (usr_…): system actors ('cleanup', the daily checks) and fixed targets are no one.
 */
export function jobUserIds(job: Pick<AdminJob, 'actorId' | 'targetKind' | 'targetId' | 'params'>): string[] {
	const ids = collectPersonIds({ actorId: job.actorId, ...(job.targetKind === 'user' ? { targetUserId: job.targetId } : {}), params: job.params });
	return [...ids].filter((id) => id.startsWith('usr_'));
}

/** Erasure jobs: once one succeeds its row no longer names the erased account (#1253). */
const ERASE_KINDS = new Set<string>(['user.delete-data', 'user.erase-run']);

/** Whether Retry applies: a job that failed, or one an admin cancelled. */
export const canRetry = (job: Pick<AdminJob, 'status'>) => job.status === 'failed' || job.status === 'cancelled';
/** Whether Cancel applies to the kind at all (never to a data erasure). */
export const cancellableKind = (kind: string) => !(ADMIN_JOB_UNCANCELLABLE_KINDS as readonly string[]).includes(kind);
/** Whether Cancel applies: a job of a cancellable kind that has not finished. */
export const canCancel = (job: Pick<AdminJob, 'status' | 'kind'>) => cancellableKind(job.kind) && !FINISHED.has(job.status);

/**
 * Queues a failed job again with a fresh retry budget. A cancelled one only with `allowCancelled`: the
 * Jobs page's Retry, which admin-api allows after checking the job kind's own permissions.
 */
export async function retryJob(env: JobEnv, id: string, opts: { allowCancelled?: boolean } = {}): Promise<AdminJob | null> {
	const job = await getJob(env, id);
	if (!job || !(job.status === 'failed' || (opts.allowCancelled && job.status === 'cancelled'))) return job;
	// A new run: deliveries still queued from the old one are dropped when they arrive
	const runId = crypto.randomUUID();
	let changed: boolean;
	try {
		changed = await setStatus(env, job, { status: 'queued', attempts: 0, last_error: null, finished_at: null, next_run_at: null, run_id: runId, resends: 0 }, { ifStatus: job.status });
	} catch (error) {
		// Another run of the same index is active (one per index, search migration 0156): this one stays failed
		if (!isUniqueViolation(error)) throw error;
		logger.debug('[AdminJobs] Retry refused: another run of this target is active', { jobId: job.id, kind: job.kind, targetId: job.targetId });
		return job;
	}
	if (!changed) return getJob(env, id);
	await log(env, job.id, { event: 'queued', retried: true });
	return enqueue(env, { ...job, status: 'queued', attempts: 0, lastError: null, finishedAt: null, nextRunAt: null }, runId);
}

/**
 * Stops a job that has not finished. A queued or waiting delivery is dropped when it arrives; a
 * delivery already running finishes its current step, and nothing after it runs. Retry starts it again
 * from the step it reached (handlers are idempotent and keep their progress in params).
 */
export async function cancelJob(env: JobEnv, id: string, by?: AdminJobLogEntry['by'], opts: { ifUpdatedAt?: string; ifUpdatedBefore?: string } = {}): Promise<AdminJob | null> {
	const job = await getJob(env, id);
	if (!job || !canCancel(job)) return job;
	const at = now();
	// Only while it is still unfinished (a delivery that finished it meanwhile wins, and the caller sees the job as it
	// is), and, for a stuck-job cancel, only while it has not moved since: ifUpdatedAt (as read) or ifUpdatedBefore
	const fence = (opts.ifUpdatedAt !== undefined ? ' AND updated_at = ?' : '') + (opts.ifUpdatedBefore !== undefined ? ' AND updated_at < ?' : '');
	const out = await db(env)
		.prepare(`UPDATE admin_jobs SET status = 'cancelled', finished_at = ?, next_run_at = NULL, updated_at = ? WHERE id = ? AND status IN ('queued', 'running', 'retrying')${fence}`)
		.bind(at, at, job.id, ...(opts.ifUpdatedAt !== undefined ? [opts.ifUpdatedAt] : []), ...(opts.ifUpdatedBefore !== undefined ? [opts.ifUpdatedBefore] : []))
		.run();
	if (Number((out as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0) === 0) return getJob(env, id);
	await publishAdminLiveFor(env, 'jobs', isSuperAdminOnlyJob(job.kind), jobLiveEvent(job, 'cancelled', job.attempts));
	await log(env, job.id, { event: 'cancelled', ...(by ? { by } : {}) });
	// The admin guide's sync holds a lease while it runs (one run at a time): a cancelled run frees it
	if (job.kind === 'help.sync') {
		const { releaseHelpSyncLease } = await import('../help/sync');
		await releaseHelpSyncLease(env, job.id);
	}
	return { ...job, status: 'cancelled', finishedAt: at, nextRunAt: null };
}

/**
 * Whether an admin cancelled the job: long handlers check it between their own pieces of work (a sync
 * between items), so a Cancel stops them before the step ends. A read error counts as not cancelled.
 */
export async function isCancelled(env: JobEnv, id: string): Promise<boolean> {
	try {
		const row = await db(env).prepare('SELECT status FROM admin_jobs WHERE id = ?').bind(id).first<{ status: string }>();
		return row?.status === 'cancelled';
	} catch {
		return false;
	}
}

/** Exponential backoff between deliveries: 10s, 20s, 40s … capped at 5 minutes. */
export function backoffSeconds(attempt: number): number {
	return Math.min(300, 10 * 2 ** Math.max(0, attempt - 1));
}

export interface JobMessage {
	body: unknown;
	attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

const AdminJobBody = z.object({
	id: RecordId.optional(),
	payload: z.object({
		jobId: RecordId,
		runId: z.union([RecordId, z.string().regex(/^step-[A-Za-z0-9_-]{1,128}$/)]).optional(),
		ifUnmovedSince: z.iso.datetime().optional(),
		/** A put-off delivery ('later') goes on for the one that put it off: that one's `claim` */
		claim: z.string().regex(/^step-[A-Za-z0-9_-]{1,128}$/).optional(),
	}),
});

/**
 * Consumer for the admin-jobs queue. Each message carries a job id; the job
 * row says what to do. A handler error retries the message with backoff; the
 * last attempt marks the job failed and lets the message dead-letter.
 */
export async function handleAdminJobBatch(
	batch: { messages: readonly JobMessage[] },
	env: JobEnv,
	handlers: Partial<Record<AdminJobKind, JobHandler>>,
	/** Called once when a job fails for good (its last attempt), e.g. to flag the admin's Errors page */
	onFailed?: (job: AdminJob, error: string) => Promise<void>,
	clock = Date.now,
): Promise<void> {
	for (const msg of batch.messages) {
		const parsed = AdminJobBody.safeParse(msg.body);
		if (!parsed.success) {
			logger.error('[AdminJobs] Invalid job message dropped');
			msg.ack();
			continue;
		}
		const { payload } = parsed.data;
		const { jobId } = payload;
		let job: AdminJob | null;
		let runId: string | null = null;
		try {
			const row = await withStorageRetry('read', () => readRow(env, jobId));
			job = row ? toJob(row) : null;
			runId = row?.run_id ?? null;
		} catch (error) {
			logger.warn('[AdminJobs] Could not read the job; retrying', { jobId, error: error instanceof Error ? error.message : String(error) });
			msg.retry({ delaySeconds: backoffSeconds(msg.attempts) });
			continue;
		}
		// Gone or finished (a failed or cancelled job only runs again through retryJob, with a new message)
		if (!job || FINISHED.has(job.status)) {
			msg.ack();
			continue;
		}
		// A claim consumes the step's run_id. Only its own queue redelivery may retry
		// that claim, and only while it is still running or waiting for backoff.
		const claimId = `step-${parsed.data.id ?? jobId}`;
		// What the handler knows this work by: a message without an id has none of its own
		const workId = payload.claim ?? (parsed.data.id ? claimId : undefined);
		const ownRetry = runId === claimId && msg.attempts > job.attempts && (job.status === 'retrying' || (job.status === 'running' && !job.nextRunAt));
		if (!ownRetry) {
			// Unfenced legacy messages are valid only until the first step claim.
			const staleRun = runId && (payload.runId !== undefined ? payload.runId !== runId : runId.startsWith('step-'));
			const staleRow = payload.ifUnmovedSince !== undefined && payload.ifUnmovedSince !== job.updatedAt;
			if (staleRun || staleRow) {
				msg.ack();
				continue;
			}
		}
		const waitMs = job.nextRunAt ? Date.parse(job.nextRunAt) - clock() : 0;
		if (waitMs > 0) {
			msg.retry({ delaySeconds: Math.ceil(waitMs / 1000) });
			continue;
		}
		const handler = handlers[job.kind];
		if (!handler) {
			const reason = `No handler for ${job.kind}`;
			try {
				const failed = await withStorageRetry('fail', () => setStatus(env, job, { status: 'failed', last_error: reason, finished_at: now(), next_run_at: null }, { ifStatus: job.status, ifUpdatedAt: job.updatedAt }));
				if (failed) {
					await log(env, job.id, { event: 'failed', error: reason });
					if (onFailed) await onFailed(job, reason).catch(() => undefined);
				}
			} catch (error) {
				logger.warn('[AdminJobs] Could not record a job with no handler; retrying', { jobId, kind: job.kind, error: errorMessage(error) });
				msg.retry({ delaySeconds: backoffSeconds(msg.attempts) });
				continue;
			}
			msg.ack();
			continue;
		}
		// The delivery before this one was killed mid-step, and this is the last: a kill here would leave no record and
		// dead-letter the message, so it records the failure instead of running the step once more
		if (ownRetry && job.status === 'running' && msg.attempts > ADMIN_JOB_MAX_RETRIES) {
			await failAttempt(env, msg, job, CUT_OFF_REASON, { claimed: false, onFailed });
			continue;
		}
		// Retain the first start for long duplicate scans even after their job log rolls over.
		const startedParams = job.kind.startsWith('duplicates.') && typeof job.params.duplicateStartedAt !== 'string'
			? { ...job.params, duplicateStartedAt: now() } : null;
		// The row version fences the status, due time and step checked above in one write.
		let claimAttempts = 0;
		const claim = () => {
			claimAttempts++;
			return setStatus(env, job, { status: 'running', attempts: msg.attempts, next_run_at: null, run_id: claimId, ...(job.lastError?.startsWith(OTHER_RUN_NOTE) ? { last_error: null } : {}), ...(startedParams ? { params: JSON.stringify(startedParams) } : {}) }, { ifStatus: job.status, ifUpdatedAt: job.updatedAt });
		};
		let claimed: boolean;
		try {
			claimed = payload.ifUnmovedSince !== undefined ? await claim() : await withStorageRetry('claim', claim);
		} catch (error) {
			// Never out of the batch: that retried every message in it and reported each blip as unhandled
			await failAttempt(env, msg, job, `Could not start the job: ${errorMessage(error)}`, { claimed: false, onFailed });
			continue;
		}
		if (!claimed) {
			// A transient response error may follow a committed claim. Its queue redelivery
			// can resume that claim by id; a different winner will reject the stale delivery.
			if (claimAttempts > 1) msg.retry({ delaySeconds: backoffSeconds(msg.attempts) });
			else msg.ack();
			continue;
		}
		if (startedParams) job.params = startedParams;
		await log(env, job.id, { event: 'started', attempt: msg.attempts });
		let continuationDue: string | null = null;
		try {
			const outcome = await handler(env, { ...job, attempts: msg.attempts, ...(workId ? { claim: workId } : {}) }).catch((error: unknown) => {
				if (error instanceof PartTaken) return afterOtherRun(error);
				throw error;
			});
			if ('retryError' in outcome) {
				await failAttempt(env, msg, job, outcome.retryError, { claimed: true, claimId, onFailed, progress: outcome });
				continue;
			}
			if ('dependencyFailed' in outcome) {
				// The upstream video owns the alert and Retry. Keep sidecar progress for
				// recovery, and acknowledge the delivery without a duplicate DLQ entry.
				const failed = await setStatus(env, job, {
					status: 'failed',
					params: JSON.stringify(outcome.params),
					result: JSON.stringify(outcome.result),
					last_error: outcome.dependencyFailed,
					finished_at: now(),
					next_run_at: null,
				}, { ifStatus: 'running', ifRunId: claimId });
				if (failed) await log(env, job.id, { event: 'failed', attempt: msg.attempts, error: outcome.dependencyFailed });
			} else if ('later' in outcome) {
				const due = later(outcome.later);
				const waiting = await setStatus(env, job, { next_run_at: due, ...(outcome.note ? { last_error: outcome.note } : {}) }, { ifStatus: 'running', ifRunId: claimId });
				if (waiting) {
					continuationDue = due;
					if (outcome.note) await log(env, job.id, { event: 'waiting', attempt: msg.attempts, error: outcome.note, delaySeconds: outcome.later });
					const moved = (await getJob(env, job.id))?.updatedAt;
					await jobQueueFor(env, job.kind)!.send(message(job.id, claimId, moved, workId), { delaySeconds: outcome.later });
				}
			} else if (!('params' in outcome)) {
				const finished = await setStatus(
					env,
					job,
					{
						status: 'succeeded',
						result: outcome.result ? JSON.stringify(outcome.result) : null,
						last_error: null,
						finished_at: now(),
						next_run_at: null,
						// The account is erased: the record keeps the action, not the id (#1253)
						...(ERASE_KINDS.has(job.kind) && job.targetKind === 'user' ? { target_id: ERASED_USER_ID } : {}),
					},
					{ ifStatus: 'running', ifRunId: claimId },
				);
				if (finished && ERASE_KINDS.has(job.kind) && job.targetKind === 'user') {
					// Its log lines may name the account too (an attempt's error): scrubbed with the target
					const store = db(env);
					await store.batch([
						store.prepare('DELETE FROM admin_job_users WHERE user_id = ? AND job_id = ?').bind(job.targetId, job.id),
						store.prepare('UPDATE admin_job_log SET error = replace(error, ?, ?) WHERE job_id = ? AND error IS NOT NULL').bind(job.targetId, ERASED_USER_ID, job.id),
						store.prepare('UPDATE admin_jobs SET last_error = replace(last_error, ?, ?) WHERE id = ? AND last_error IS NOT NULL').bind(job.targetId, ERASED_USER_ID, job.id),
					]);
				}
				if (finished) {
					await log(env, job.id, { event: 'succeeded', attempt: msg.attempts });
					logger.info('[AdminJobs] Job succeeded', { jobId: job.id, kind: job.kind, target: job.targetId, attempts: msg.attempts });
				}
			} else {
				// Resumable work: store the next step and queue it as a fresh delivery (unless an admin cancelled it meanwhile)
				const delay = Math.min(43200, Math.max(0, Math.round(outcome.delaySeconds ?? 0)));
				const due = delay ? later(delay) : null;
				const next = await setStatus(
					env,
					job,
					{ status: 'queued', params: JSON.stringify(outcome.params), result: outcome.result ? JSON.stringify(outcome.result) : null, next_run_at: due, resends: 0, ...(outcome.note !== undefined ? { last_error: outcome.note } : {}) },
					{ ifStatus: 'running', ifRunId: claimId },
				);
				if (next) {
					continuationDue = due;
					if (delay) await log(env, job.id, { event: 'waiting', attempt: msg.attempts, delaySeconds: delay });
					await jobQueueFor(env, job.kind)!.send(message(job.id, claimId), delay ? { delaySeconds: delay } : undefined);
				}
			}
			msg.ack();
		} catch (error) {
			await failAttempt(env, msg, job, errorMessage(error), { claimed: true, claimId, continuationDue, onFailed });
		}
	}
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One delivery of the job failed: `reason` is why. Before the last attempt it is retried with backoff; on the last the
 * job is recorded failed and the admin flagged with Retry, and the message is acked (unless that record could not be
 * written: then the DLQ has it). `claimed: false`: the delivery never got to run the job (its claim failed), so before
 * the last attempt the row is left as it was, for the redelivery to claim.
 */
async function failAttempt(
	env: JobEnv,
	msg: JobMessage,
	job: AdminJob,
	reason: string,
	opts: { claimed: boolean; claimId?: string; continuationDue?: string | null; onFailed?: (job: AdminJob, error: string) => Promise<void>; progress?: { params: Record<string, unknown>; result: Record<string, unknown> } },
): Promise<void> {
	const last = msg.attempts > ADMIN_JOB_MAX_RETRIES;
	// A failed continuation send retries the already-saved step on this delivery.
	// Keep its deadline when it is later than the normal retry backoff.
	const nowMs = Date.now();
	const retryAt = Math.max(nowMs + backoffSeconds(msg.attempts) * 1000, opts.continuationDue ? Date.parse(opts.continuationDue) : 0);
	const delay = Math.ceil((retryAt - nowMs) / 1000);
	const progress = opts.progress ? { params: JSON.stringify(opts.progress.params), result: JSON.stringify(opts.progress.result) } : {};
	let unrecorded = false;
	// The record is the same written once or twice (a transient D1 error is retried in place)
	const recorded =
		!last && !opts.claimed
			? true
			: await withStorageRetry('record', () =>
					setStatus(
						env,
						job,
						{ ...progress, ...(last ? { status: 'failed', last_error: reason, finished_at: now(), next_run_at: null } : { status: 'retrying', last_error: reason, next_run_at: new Date(retryAt).toISOString() }) },
						{ unlessCancelled: true, ...(opts.claimed ? { ifRunId: opts.claimId } : { ifUpdatedAt: job.updatedAt }) },
					),
				).catch(() => {
					unrecorded = true;
					return true;
				});
	// Cancelled while this attempt ran: nothing more runs, no alert
	if (!recorded) {
		msg.ack();
		return;
	}
	await log(env, job.id, last ? { event: 'failed', attempt: msg.attempts, error: reason } : { event: 'failed_attempt', attempt: msg.attempts, error: reason, delaySeconds: delay });
	if (last) {
		// Flags the admin: the job shows "failed — Retry", and this alert reaches the logs
		logger.error('[AdminJobs] Job failed after retries', { alert: 'admin_job_failed', jobId: job.id, kind: job.kind, target: job.targetId, attempts: msg.attempts, error: reason });
		// R2 transcode actions also raise an Errors page item with Retry (videos admin → Delivery)
		if (job.kind.startsWith('media.transcode-')) {
			const { reportActionFailed } = await import('../media/troubleshoot');
			await reportActionFailed(env as never, job, reason).catch(() => undefined);
		}
		if (opts.onFailed) await opts.onFailed(job, reason).catch(() => undefined);
		// Failed for good and recorded: the job shows "failed — Retry" and its Errors page item has the Retry.
		// Not to the DLQ as well: that only added a second item whose Replay cannot run an admin job
		// (production 2026-11-30: 171 "Queue message dead-lettered (AdminJob)", each one an import.attach
		// that had already failed and been flagged). Only a failure that could not be recorded goes on to the DLQ.
		if (!unrecorded) {
			msg.ack();
			return;
		}
	} else {
		logger.warn('[AdminJobs] Job attempt failed; retrying', { jobId: job.id, kind: job.kind, attempts: msg.attempts, error: reason });
	}
	// With backoff; after max_retries the queue moves the message to the DLQ
	msg.retry({ delaySeconds: delay });
}

// ---------------------------------------------------------------------------
// Watchdog (#2458 review S3): unfinished jobs that stopped moving
// ---------------------------------------------------------------------------

/**
 * How long an unfinished job may go without its row moving before the watchdog looks at it. A step runs for
 * minutes at most (a queue consumer's limit), a put-off delivery ('later') waits at most 10, a retry at most 5,
 * and a delayed next step has its next_run_at, which counts instead.
 */
export const STALLED_AFTER_MS = 30 * 60 * 1000;
/** After the watchdog sent a stalled job again, how long it may still not move before it is stopped as failed. */
export const STOP_AFTER_RESEND_MS = 3 * 60 * 60 * 1000;
/** How often the watchdog sends one step again (admin_jobs.resends) before it stops the job as failed. */
export const MAX_STALLED_RESENDS = 3;
/** Jobs looked at per status per run (oldest first): the next run takes the rest. */
export const WATCHDOG_BATCH = 50;
export const WATCHDOG_LAST_RUN_KEY = 'admin-jobs:watchdog:last';
export const STALLED_STOP_REASON = 'Stopped: no progress for hours, even after the watchdog sent it again';
/** A step whose worker was killed (a CPU, memory or time limit): no code of that delivery could record why. */
export const CUT_OFF_REASON = 'Stopped: this step stalled. The worker was cut off in the middle of it (usually a CPU, memory or time limit) and it has no deliveries left';

export interface WatchdogRun {
	at: string;
	/** 'cron', or the admin who ran it from Operations › Jobs */
	by: string;
	checked: number;
	resent: number;
	stopped: number;
	/** Some stalled jobs were left for the next run (more than one batch) */
	more: boolean;
}

/**
 * Re-delivers or stops unfinished admin jobs whose row has not moved for STALLED_AFTER_MS (a delivery lost by the
 * queue, a consumer killed mid-step). The first time, the job gets one more delivery that runs only while the row is
 * still as it was (`ifUnmovedSince`), so a delivery that was merely late does not run a step twice; the log says so.
 * If the row still has not moved STOP_AFTER_RESEND_MS after that, the job is marked failed with the reason and the
 * admin flagged with Retry (`onFailed`), which also frees its index for a new rebuild (search migration 0156).
 *
 * A delivery that is killed mid-step moves the row first (its claim), so "has not moved" alone never ends a step that
 * kills every delivery (production 2026-12-13: one scan sent again and dead-lettered every ~40 minutes for a day).
 * Two more stops: a job whose last delivery was cut off is failed at once, and a step is sent again at most
 * MAX_STALLED_RESENDS times (a finished step starts the count over).
 *
 * Reads only idx_admin_jobs_status ranges (status, updated_at) and each candidate's newest log line.
 */
export async function sweepStalledJobs(
	env: JobEnv,
	opts: { now?: number; by?: string; onFailed?: (job: AdminJob, error: string) => Promise<void> } = {},
): Promise<WatchdogRun> {
	const nowMs = opts.now ?? Date.now();
	const store = db(env);
	const cutoff = new Date(nowMs - STALLED_AFTER_MS).toISOString();
	const run: WatchdogRun = { at: new Date(nowMs).toISOString(), by: opts.by ?? 'cron', checked: 0, resent: 0, stopped: 0, more: false };
	for (const status of ['queued', 'running', 'retrying'] as const) {
		const { results } = await store
			.prepare(`SELECT ${COLUMNS} FROM admin_jobs WHERE status = ? AND updated_at < ? AND (next_run_at IS NULL OR next_run_at < ?) ORDER BY updated_at LIMIT ?`)
			.bind(status, cutoff, cutoff, WATCHDOG_BATCH + 1)
			.all<JobRow>();
		if (results.length > WATCHDOG_BATCH) run.more = true;
		for (const row of results.slice(0, WATCHDOG_BATCH)) {
			run.checked++;
			const job = toJob(row);
			const last = await store.prepare('SELECT event, at FROM admin_job_log WHERE job_id = ? ORDER BY id DESC LIMIT 1').bind(job.id).first<{ event: string; at: string }>();
			try {
				const sentAgain = last?.event === 'stalled' && last.at > job.updatedAt;
				// Its last delivery started and never ended: the queue has none left
				const cutOff = job.status === 'running' && !job.nextRunAt && job.attempts >= ADMIN_JOB_MAX_ATTEMPTS;
				// Sent again already and still not moved: it may still be on its way
				if (sentAgain && Date.parse(last.at) > nowMs - STOP_AFTER_RESEND_MS) continue;
				if (sentAgain || cutOff || Number(row.resends ?? 0) >= MAX_STALLED_RESENDS) {
					// Stopped, unless it moved or was cancelled meanwhile
					const reason = cutOff ? CUT_OFF_REASON : STALLED_STOP_REASON;
					const stopped = await setStatus(env, job, { status: 'failed', last_error: reason, finished_at: new Date(nowMs).toISOString(), next_run_at: null }, { unlessCancelled: true, ifUpdatedAt: job.updatedAt });
					if (!stopped) continue;
					run.stopped++;
					await log(env, job.id, { event: 'failed', error: reason });
					logger.error('[AdminJobs] Stalled job stopped', { alert: 'admin_job_failed', jobId: job.id, kind: job.kind, target: job.targetId, since: job.updatedAt, reason });
					if (opts.onFailed) await opts.onFailed(job, reason).catch(() => undefined);
					else flagAdminJobFailed(env, job, reason);
					continue;
				}
				const queue = jobQueueFor(env, job.kind);
				if (!queue) throw new Error('ADMIN_JOBS_QUEUE is not bound');
				// Counted first, so a failure here never sends it uncounted. Not updated_at: the delivery is fenced on it
				await store.prepare('UPDATE admin_jobs SET resends = resends + 1 WHERE id = ?').bind(job.id).run();
				await queue.send(message(job.id, row.run_id ?? null, job.updatedAt));
				run.resent++;
				// delaySeconds: how long it had not moved, for the log line
				await log(env, job.id, { event: 'stalled', delaySeconds: Math.round((nowMs - Date.parse(job.updatedAt)) / 1000) });
				logger.warn('[AdminJobs] Stalled job sent again', { jobId: job.id, kind: job.kind, status: job.status, since: job.updatedAt });
			} catch (error) {
				logger.error('[AdminJobs] Watchdog could not handle a stalled job', { jobId: job.id, kind: job.kind, error: errorMessage(error) });
			}
		}
	}
	await store
		.prepare("INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
		.bind(WATCHDOG_LAST_RUN_KEY, JSON.stringify(run), nowMs)
		.run();
	return run;
}

/** The watchdog's last run (Operations › Jobs), or null before its first. */
export async function lastWatchdogRun(env: JobEnv): Promise<WatchdogRun | null> {
	const row = await db(env).prepare('SELECT value FROM search_meta WHERE key = ?').bind(WATCHDOG_LAST_RUN_KEY).first<{ value: string }>();
	const parsed = parse(row?.value ?? null);
	return parsed ? (parsed as unknown as WatchdogRun) : null;
}
