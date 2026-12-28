/**
 * The videos admin's Captions jobs view (admin-api /admin/content/captions/jobs): every
 * transcription and translation job by state, with Retry, Cancel and "Cancel duplicates".
 *
 * Every query filters on `status`, so it reads idx_caption_jobs_status (search migration 0142)
 * and never scans the whole table. Retry and Cancel are the jobs module's own (jobs.ts): Cancel
 * refunds the minutes, and the processor drops a cancelled job's waiting message (its progress
 * report answers 409).
 */
import {
	ADMIN_CAPTION_JOBS_PAGE_MAX,
	CAPTION_JOB_STATUSES,
	CAPTION_JOB_ORIGINS,
	CAPTION_JOB_TERMINAL,
	captionJobOriginSql,
	type AdminCaptionJob,
	type AdminCaptionWaitingGroup,
	type CaptionJobOrigin,
	type AdminCaptionJobFilter,
	type AdminCaptionJobsPage,
	type CaptionJobStatus,
	type VideoObject,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import { CaptionJobHttpError, cancelJob, dailyCaptionBudgetUsd, readCaptionSettings, retryJob, toJob, type CaptionJobsEnv, type JobRow } from './jobs';

export const ACTIVE_CAPTION_STATUSES: readonly CaptionJobStatus[] = CAPTION_JOB_STATUSES.filter((s) => !CAPTION_JOB_TERMINAL.includes(s));

/** The statuses a tab lists (every tab names its statuses, so the query uses the status index). */
export function statusesFor(filter: AdminCaptionJobFilter): readonly CaptionJobStatus[] {
	switch (filter) {
		case 'active':
			return ACTIVE_CAPTION_STATUSES;
		case 'all':
			return CAPTION_JOB_STATUSES;
		default:
			return [filter];
	}
}

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(', ');

const db = (env: CaptionJobsEnv) => {
	if (!env.SEARCH_DB) throw new CaptionJobHttpError(503, 'unavailable');
	return env.SEARCH_DB as D1Database;
};

/** Keyset cursor: the last row's created_at and id (newest first). */
export function encodeCursor(row: { created_at: string; id: string }): string {
	return btoa(JSON.stringify([row.created_at, row.id]));
}
export function decodeCursor(cursor: string | undefined | null): { createdAt: string; id: string } | null {
	if (!cursor) return null;
	try {
		const [createdAt, id] = JSON.parse(atob(cursor)) as unknown[];
		return typeof createdAt === 'string' && typeof id === 'string' && createdAt.length <= 40 && id.length <= 128 ? { createdAt, id } : null;
	} catch {
		return null;
	}
}

/** The next 00:00 UTC after `now` (the caption budget's day). */
export function nextUtcMidnight(now: Date): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
}

/** 00:00 UTC on the 1st of the month after `now` (the caption budget's period with no daily limit). */
export function nextUtcMonth(now: Date): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

async function videoTitles(env: CaptionJobsEnv, ids: string[]): Promise<Map<string, string>> {
	const unique = [...new Set(ids)];
	if (!unique.length) return new Map();
	try {
		const rows = await db(env)
			.prepare(`SELECT id, json_extract(payload, '$.title') AS title FROM search_videos WHERE id IN (${placeholders(unique.length)})`)
			.bind(...unique)
			.all<{ id: string; title: string | null }>();
		return new Map((rows.results ?? []).filter((r) => typeof r.title === 'string' && r.title).map((r) => [r.id, r.title!]));
	} catch (error) {
		// Titles are a nicety: the view still lists the jobs by video id
		logger.debug('[CaptionJobs] Video titles unavailable', { error: error instanceof Error ? error.message : String(error) });
		return new Map();
	}
}

/**
 * Active jobs of the same video, language and kind after the oldest one. A job somebody pressed the button for
 * (`request_key`) is meant to run beside another, and the kids check's own is a job of another kind: neither is a duplicate.
 */
async function activeDuplicateGroups(env: CaptionJobsEnv): Promise<Array<{ video_id: string; language: string; kind: string; n: number }>> {
	const rows = await db(env)
		.prepare(
			`SELECT video_id, language, kind, COUNT(*) AS n FROM caption_jobs
			 WHERE status IN (${placeholders(ACTIVE_CAPTION_STATUSES.length)}) AND kids_media IS NULL AND request_key IS NULL
			 GROUP BY video_id, language, kind HAVING COUNT(*) > 1`,
		)
		.bind(...ACTIVE_CAPTION_STATUSES)
		.all<{ video_id: string; language: string; kind: string; n: number }>();
	return rows.results ?? [];
}

/**
 * Jobs waiting for the caption budget by kind and who started them (the summary's split: a person's
 * transcription next to a bulk backlog of imported translations). Reads only waiting rows (status index).
 */
export async function waitingCaptionJobsByKind(env: CaptionJobsEnv): Promise<AdminCaptionWaitingGroup[]> {
	const rows = await db(env)
		.prepare(
			`SELECT kind, ${captionJobOriginSql('caption_jobs')} AS origin, COUNT(*) AS n FROM caption_jobs
			 WHERE status = 'waiting_budget' GROUP BY 1, 2`,
		)
		.all<{ kind: string; origin: string; n: number }>();
	const rank = (o: CaptionJobOrigin) => CAPTION_JOB_ORIGINS.indexOf(o);
	return (rows.results ?? [])
		.map((r) => ({
			kind: r.kind === 'translate' ? ('translate' as const) : ('transcribe' as const),
			origin: (CAPTION_JOB_ORIGINS as readonly string[]).includes(r.origin) ? (r.origin as CaptionJobOrigin) : 'person',
			count: Number(r.n),
		}))
		.filter((g) => g.count > 0)
		// In the order of the queue's levels (CAPTION_JOB_ORIGINS), then transcription before translation
		.sort((a, b) => rank(a.origin) - rank(b.origin) || (a.kind === b.kind ? 0 : a.kind === 'transcribe' ? -1 : 1));
}

export async function listAdminCaptionJobs(
	env: CaptionJobsEnv,
	query: { filter: AdminCaptionJobFilter; limit?: number; cursor?: string | null },
	now = new Date(),
): Promise<AdminCaptionJobsPage> {
	const limit = Math.min(ADMIN_CAPTION_JOBS_PAGE_MAX, Math.max(1, Math.floor(query.limit ?? 50)));
	const statuses = statusesFor(query.filter);
	const after = decodeCursor(query.cursor);
	const [page, counts, groups, settings, waitingByKind] = await Promise.all([
		db(env)
			.prepare(
				`SELECT * FROM caption_jobs WHERE status IN (${placeholders(statuses.length)})
				 ${after ? 'AND (created_at < ? OR (created_at = ? AND id < ?))' : ''}
				 ORDER BY created_at DESC, id DESC LIMIT ?`,
			)
			.bind(...statuses, ...(after ? [after.createdAt, after.createdAt, after.id] : []), limit + 1)
			.all<JobRow>(),
		db(env)
			.prepare(`SELECT status, COUNT(*) AS n FROM caption_jobs WHERE status IN (${placeholders(CAPTION_JOB_STATUSES.length)}) GROUP BY status`)
			.bind(...CAPTION_JOB_STATUSES)
			.all<{ status: CaptionJobStatus; n: number }>(),
		activeDuplicateGroups(env),
		readCaptionSettings(env),
		waitingCaptionJobsByKind(env),
	]);
	const rows = page.results ?? [];
	const more = rows.length > limit;
	const shown = more ? rows.slice(0, limit) : rows;
	const titles = await videoTitles(env, shown.map((r) => r.video_id));
	const jobs: AdminCaptionJob[] = shown.map((r) => ({
		...toJob(r),
		costUsd: Number(r.cost_usd ?? 0),
		attempts: Number(r.attempts ?? 1),
		videoTitle: titles.get(r.video_id) ?? null,
	}));
	return {
		jobs,
		nextCursor: more ? encodeCursor(shown[shown.length - 1]!) : null,
		counts: Object.fromEntries((counts.results ?? []).map((c) => [c.status, Number(c.n)])),
		duplicates: groups.reduce((sum, g) => sum + Number(g.n) - 1, 0),
		dailyCapUsd: dailyCaptionBudgetUsd(settings),
		monthlyBudgetUsd: settings.monthlyBudgetUsd,
		dailyShare: settings.budgetDailyShare,
		resetsAt: settings.budgetDailyShare === null ? nextUtcMonth(now) : nextUtcMidnight(now),
		waitingByKind,
	};
}

async function readJobRow(env: CaptionJobsEnv, jobId: string): Promise<JobRow> {
	const row = await db(env).prepare('SELECT * FROM caption_jobs WHERE id = ?').bind(jobId).first<JobRow>();
	if (!row) throw new CaptionJobHttpError(404, 'job_not_found');
	return row;
}

/** The admin's Cancel of an active job (refunds what it had not used). */
export async function adminCancelCaptionJob(env: CaptionJobsEnv, jobId: string, now = new Date()) {
	const row = await readJobRow(env, jobId);
	return cancelJob(env, row.video_id, jobId, now);
}

/** The admin's Retry of a failed job (free of charge, like the Errors page's). */
export async function adminRetryCaptionJob(env: CaptionJobsEnv, jobId: string, video: (videoId: string) => Promise<VideoObject | null>, now = new Date()) {
	const row = await readJobRow(env, jobId);
	if (row.status !== 'failed') throw new CaptionJobHttpError(409, 'job_not_failed');
	return retryJob(env, jobId, await video(row.video_id), now);
}

/** Cancels per call at most (each cancel is a few database calls and a work-folder delete). */
export const CANCEL_DUPLICATES_MAX = 100;

/**
 * Among active jobs, keeps the oldest of each video, language and kind and cancels the rest.
 * `remaining` > 0 when there were more than one call cancels; jobs writing their draft are skipped.
 */
export async function cancelDuplicateCaptionJobs(env: CaptionJobsEnv, now = new Date()): Promise<{ cancelled: number; skipped: number; remaining: number; jobIds: string[] }> {
	const groups = await activeDuplicateGroups(env);
	const total = groups.reduce((sum, g) => sum + Number(g.n) - 1, 0);
	const jobIds: string[] = [];
	let skipped = 0;
	for (const g of groups) {
		if (jobIds.length >= CANCEL_DUPLICATES_MAX) break;
		const rows = await db(env)
			.prepare(
				`SELECT id, video_id FROM caption_jobs
				 WHERE status IN (${placeholders(ACTIVE_CAPTION_STATUSES.length)}) AND video_id = ? AND language = ? AND kind = ? AND kids_media IS NULL AND request_key IS NULL
				 ORDER BY created_at ASC, id ASC`,
			)
			.bind(...ACTIVE_CAPTION_STATUSES, g.video_id, g.language, g.kind)
			.all<{ id: string; video_id: string }>();
		for (const extra of (rows.results ?? []).slice(1)) {
			if (jobIds.length >= CANCEL_DUPLICATES_MAX) break;
			try {
				const job = await cancelJob(env, extra.video_id, extra.id, now);
				if (job.status === 'cancelled') jobIds.push(extra.id);
				else skipped++;
			} catch (error) {
				if (error instanceof CaptionJobHttpError && error.code === 'job_finishing') {
					skipped++;
					continue;
				}
				throw error;
			}
		}
	}
	return { cancelled: jobIds.length, skipped, remaining: Math.max(0, total - jobIds.length - skipped), jobIds };
}
