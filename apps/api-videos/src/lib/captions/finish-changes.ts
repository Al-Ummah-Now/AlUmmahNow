/**
 * Finishes what a step of the caption versions left undone (versions.ts), admin job
 * 'captions.finish-changes':
 *
 * - a publish, unpublish or new default whose files or video record were not all written
 *   (`caption_version_counters`: `synced_seq` behind `publish_seq`), and then the search text;
 * - a deleted version whose text is still stored (`caption_version_deletions`);
 * - a file of the release before versions whose hour is over (`caption_old_files`, oldFiles.ts).
 *
 * Started by the request that failed, and every 10 minutes by the cron while something is left. The
 * job is tried again like every admin job; one that fails for good shows on the Jobs and Errors pages
 * with Retry, and an hour later the cron tries the same one again. Everything it does may be done already.
 */
import type { AdminJob } from '@al-ummah/shared-types';
import { createJob, listJobs, retryJob, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';
import { OLD_FILE_DUE, oldFileDue, removeOldFile, tickOldFiles, type OldFileRow } from './oldFiles';
import { finishDeletion, syncPublished, versionsDb, type CaptionVersionsEnv, type VersionDeletion } from './versions';

export const CAPTION_CHANGES_JOB = 'captions.finish-changes' as const;
/** One job for all videos */
export const CAPTION_CHANGES_TARGET = 'caption-versions';
/** What failed a moment ago is tried after this (seconds). */
const START_DELAY = 30;
const FAILED_AGAIN_MS = 3600_000;
const PER_STEP = 20;

/** Queues the job unless it is at work, or failed within the hour. Never throws: the cron asks again. */
export async function kickCaptionChanges(env: Pick<CaptionVersionsEnv, 'SEARCH_DB' | 'ADMIN_JOBS_QUEUE'>, now = Date.now()): Promise<AdminJob | null> {
	if (!env.SEARCH_DB || !env.ADMIN_JOBS_QUEUE) return null;
	const jobs = env as unknown as JobEnv;
	try {
		const [last] = await listJobs(jobs, { targetKind: 'video', targetId: CAPTION_CHANGES_TARGET, limit: 1 });
		if (last && (last.status === 'queued' || last.status === 'running' || last.status === 'retrying')) return last;
		if (last?.status === 'failed') return now - Date.parse(last.updatedAt) < FAILED_AGAIN_MS ? last : await retryJob(jobs, last.id);
		return await createJob(jobs, { kind: CAPTION_CHANGES_JOB, targetKind: 'video', targetId: CAPTION_CHANGES_TARGET, actorId: 'system', delaySeconds: START_DELAY });
	} catch (error) {
		logger.warn('[CaptionVersions] The job for unfinished changes could not be started; the cron starts it', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Cron: starts the job when something is left to do. */
export async function finishCaptionChangesIfPending(env: Pick<CaptionVersionsEnv, 'SEARCH_DB' | 'ADMIN_JOBS_QUEUE'>, now = Date.now()): Promise<AdminJob | null> {
	if (!env.SEARCH_DB) return null;
	const db = versionsDb(env);
	await tickOldFiles(db, now);
	const left = await db
		.prepare(`SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM caption_version_deletions) OR EXISTS (SELECT 1 FROM caption_version_counters WHERE publish_seq > synced_seq) OR EXISTS (SELECT 1 FROM caption_old_files WHERE ${OLD_FILE_DUE})`)
		.bind(...oldFileDue(now))
		.first();
	return left ? kickCaptionChanges(env, now) : null;
}

/** One step: some of the deletions, then some of the swaps, then some of the old files. One that fails does not hold up the rest. */
export async function runCaptionChangesStep(env: CaptionVersionsEnv, job: AdminJob, now = Date.now()): Promise<JobOutcome> {
	const db = versionsDb(env);
	const p = job.params as { deletedTo?: string; swapped?: [string, string]; removedTo?: string; finished?: number; failed?: number; error?: string };
	let { finished = 0, failed = 0, error: firstError } = p;
	const attempt = async (what: Record<string, string>, work: () => Promise<unknown>) => {
		try {
			await work();
			finished++;
		} catch (error) {
			failed++;
			const message = error instanceof Error ? error.message : String(error);
			firstError ??= `${what.videoId}: ${message}`;
			logger.warn('[CaptionVersions] An unfinished change failed again', { ...what, error: message });
		}
	};
	const [deletedTo, [video, language], removedTo] = [p.deletedTo ?? '', p.swapped ?? ['', ''], p.removedTo ?? ''];
	const [deletions, swaps, files] = await db.batch([
		db.prepare('SELECT version_id, video_id, language, legacy FROM caption_version_deletions WHERE version_id > ? ORDER BY version_id LIMIT ?').bind(deletedTo, PER_STEP),
		db.prepare('SELECT video_id, language FROM caption_version_counters WHERE publish_seq > synced_seq AND (video_id, language) > (?, ?) ORDER BY video_id, language LIMIT ?').bind(video, language, PER_STEP),
		db.prepare(`SELECT object_key, video_id, language, mark FROM caption_old_files WHERE object_key > ? AND ${OLD_FILE_DUE} ORDER BY object_key LIMIT ?`).bind(removedTo, ...oldFileDue(now), PER_STEP),
	]);
	const deleted = deletions!.results as VersionDeletion[];
	const swapped = swaps!.results as Array<{ video_id: string; language: string }>;
	for (const d of deleted) await attempt({ videoId: d.video_id, versionId: d.version_id }, () => finishDeletion(env, d));
	for (const s of swapped) await attempt({ videoId: s.video_id, language: s.language }, () => syncPublished(env, s.video_id, s.language, { repair: true }));
	const old = files!.results as unknown as OldFileRow[];
	for (const f of old) await attempt({ videoId: f.video_id, key: f.object_key }, () => removeOldFile(env, f));
	if (deleted.length === PER_STEP || swapped.length === PER_STEP || old.length === PER_STEP) {
		const last = swapped.at(-1);
		return {
			done: false,
			params: { deletedTo: deleted.at(-1)?.version_id ?? deletedTo, swapped: last ? [last.video_id, last.language] : [video, language], removedTo: old.at(-1)?.object_key ?? removedTo, finished, failed, ...(firstError ? { error: firstError } : {}) },
			result: { finished, failed },
		};
	}
	// From the start again on the next try: what is done is no longer listed
	if (failed) return { retryError: `${failed} unfinished: ${firstError}`, params: {}, result: { finished, failed } };
	return { done: true, result: { finished } };
}
