/**
 * The originals retention sweep as an admin job (#2436 review): 'media.sweep-originals', target 'video' /
 * ORIGINALS_SWEEP_TARGET. The daily cron queues it (never two at once); each step deletes one page
 * (originals.ts sweepOriginalsPage) and queues the next from its cursor. The window is read once, on the first
 * step, from the retention setting: when that read fails the step throws, so the job retries with backoff and,
 * out of retries, fails onto the admin Errors page and the Jobs list (never deleting by the defaults).
 */
import type { AdminJob } from '@al-ummah/shared-types';
import { createJob, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';
import { originalsSweepWindow, sweepOriginalsPage, type OriginalsEnv, type OriginalsSweepCursor, type OriginalsSweepWindow } from './originals';

export const ORIGINALS_SWEEP_JOB = 'media.sweep-originals' as const;
export const ORIGINALS_SWEEP_TARGET = 'media-originals';

export type OriginalsSweepJobEnv = OriginalsEnv & JobEnv;

interface SweepParams {
	window?: OriginalsSweepWindow;
	after?: OriginalsSweepCursor | null;
	deleted?: number;
	kept?: number;
	failed?: number;
	pages?: number;
}

const isActive = (job: AdminJob) => job.status === 'queued' || job.status === 'running' || job.status === 'retrying';

/** From the daily cron: queue a pass unless one is still going. Null when the originals bucket or the queue is missing. */
export async function startOriginalsSweep(env: OriginalsSweepJobEnv): Promise<AdminJob | null> {
	if (!env.SEARCH_DB || !env.MEDIA_ORIGINALS || !env.ADMIN_JOBS_QUEUE) return null;
	const active = (await listJobs(env, { targetKind: 'video', targetId: ORIGINALS_SWEEP_TARGET, limit: 5 })).find((job) => job.kind === ORIGINALS_SWEEP_JOB && isActive(job));
	if (active) return active;
	const job = await createJob(env, { kind: ORIGINALS_SWEEP_JOB, targetKind: 'video', targetId: ORIGINALS_SWEEP_TARGET, params: {}, actorId: 'system' });
	logger.info('[Originals] Retention sweep queued', { jobId: job.id });
	return job;
}

/** One page; the next is queued at once from the cursor. Throws (the job retries) when the setting or D1 can't be read. */
export async function runOriginalsSweepStep(env: OriginalsSweepJobEnv, job: Pick<AdminJob, 'params'>, now = Date.now()): Promise<JobOutcome> {
	const params = (job.params ?? {}) as SweepParams;
	const window = params.window ?? (await originalsSweepWindow(env, now));
	const step = await sweepOriginalsPage(env, window, params.after ?? null);
	const totals = {
		deleted: (params.deleted ?? 0) + step.deleted,
		kept: (params.kept ?? 0) + step.kept,
		failed: (params.failed ?? 0) + step.failed,
		pages: (params.pages ?? 0) + 1,
	};
	if (step.next) return { done: false, params: { window, after: step.next, ...totals }, result: totals };
	logger.info('[Originals] Retention sweep finished', totals);
	return { done: true, result: { ...totals, keepUntil: window.keepUntil, maxUntil: window.maxUntil } };
}
