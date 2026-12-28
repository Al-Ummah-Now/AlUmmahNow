/**
 * Caption jobs that went silent: their queue message or their worker is gone, so nobody will ever end them. Such a job
 * would hold its minutes, refuse a new request in its language and keep a place in the budget's line for ever.
 *
 * Once a minute (api-videos cron) the jobs that are silent for longer than their state allows (isCaptionJobLost) are
 * read from an index, some at a time. Each is sent again once, by itself, as a new run (`attempts`) that goes on where
 * the work stopped: what was already transcribed or translated is kept, and the minutes stay the one hold it has. A job
 * that goes silent again ends as failed: its minutes come back, an admin gets it on the Errors page with Retry, and the
 * creator can ask again.
 *
 * A message of the run before is refused by its run number (refuseOlderRun), so one that was only late does nothing.
 */
import { CAPTION_JOB_STALLED, captionJobLostCutoffs, captionJobLostSql, isCaptionJobLost, type VideoObject } from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { CaptionJobHttpError, audioMessage, endJob, flagAdmin, jobMessage, readCaptionSettings, readRow, reviewAudioManifest, snapshotSource, toJob, translateMessage, withVersion, type CaptionJobsEnv, type JobRow } from './jobs';

/** Jobs looked after per run; the rest wait for the next minute. */
export const LOST_JOBS_PER_RUN = 20;
/** The new message comes after the row says which run it is: before that it would be refused. */
const RESEND_DELAY_SECONDS = 60;

const ACTIVE = "status NOT IN ('ready', 'failed', 'cancelled')";

type Ctx = { waitUntil(p: Promise<unknown>): void } | undefined;
type SweepEnv = CaptionJobsEnv & { videos?: unknown };

/** What became of a job: sent again, ended, or not lost after all (it said something, or another run took it). */
export type LostJobOutcome = 'resent' | 'ended' | 'alive';

/** Looks after one job; `video`: its video when the caller has it (null: deleted). */
export async function handleLostCaptionJob(env: CaptionJobsEnv, jobId: string, video: VideoObject | null, ctx: Ctx, now = new Date()): Promise<LostJobOutcome> {
	const row = await readRow(env, jobId);
	if (!row || !isCaptionJobLost(row, now.getTime())) return 'alive';
	if (!video || video.isDeleted) {
		// Nobody is left to retry it for
		return (await endJob(env, row, { outcome: 'failed', error: 'video_gone' }, ctx, now, { ifSilent: true })) ? 'ended' : 'alive';
	}
	if (Number(row.lost_resends ?? 0) === 0) {
		const resent = await resend(env, row, video, now);
		if (resent !== 'cannot') return resent;
	}
	if (!(await endJob(env, row, { outcome: 'failed', error: CAPTION_JOB_STALLED }, ctx, now, { ifSilent: true }))) return 'alive';
	flagAdmin(env, ctx, toJob(row), `The job stopped answering: nothing was heard from it since ${row.updated_at}, while it was "${row.status}"${Number(row.lost_resends ?? 0) > 0 ? ', although it was sent again' : ''}. Its minutes were given back.`);
	return 'ended';
}

/** The message that goes on where the job stopped, and the state it waits in; null when its work so far is gone. */
async function nextMessage(env: CaptionJobsEnv, row: JobRow, run: number, video: VideoObject, now: Date): Promise<{ status: 'queued' | 'extracting'; send: () => Promise<unknown>; manifest: string | null } | null> {
	const job = toJob(await withVersion(env, row));
	const later = { delaySeconds: RESEND_DELAY_SECONDS };
	if (job.kind === 'translate') {
		const { queue } = env;
		if (!queue) throw new Error('queue not bound');
		const message = translateMessage(job, run, video, await readCaptionSettings(env), now);
		return {
			status: 'queued',
			manifest: null,
			send: async () => {
				if (job.source === 'published' || job.sourceVersionId) await snapshotSource(env, job, { keep: true });
				await queue.send(message, later);
			},
		};
	}
	const { TRANSCODE_QUEUE, queue } = env;
	if (!TRANSCODE_QUEUE || !queue) throw new Error('queue not bound');
	const known = row.status === 'extracting' ? null : row.audio_manifest_key;
	// It never got as far as looking for its audio. The kids check's job keeps to the media it was started for
	const manifest = known ?? (row.status === 'extracting' || typeof row.kids_media === 'string' ? null : await reviewAudioManifest(env, video));
	const media = env.MEDIA_PRIVATE;
	if (manifest && (await (media?.head ? media.head(manifest) : media?.get(manifest)))) {
		const message = jobMessage(job, run, manifest, video.title, await readCaptionSettings(env), now, row.kids_media);
		message.payload.resume = true;
		return { status: 'queued', manifest, send: () => queue.send(message, later) };
	}
	// Its audio is gone with some of it transcribed: starting over would pay for that part twice
	if (Number(row.progress_done ?? 0) > 0) return null;
	return { status: 'extracting', manifest: null, send: () => TRANSCODE_QUEUE.send(audioMessage(row.id, run, row.video_id, row.kids_media || null, now), later) };
}

/**
 * Sends the job again as a new run. Only one caller does (the first statement is a compare-and-swap), and only once in
 * the job's life until an admin retries it: when anything after that is lost too, the job ends at its next silence. A
 * queue that refuses the message leaves the job as it was, for the next minute.
 */
async function resend(env: CaptionJobsEnv, row: JobRow, video: VideoObject, now: Date): Promise<'resent' | 'alive' | 'cannot'> {
	const db = env.SEARCH_DB as D1Database;
	const at = now.toISOString();
	const run = Number(row.attempts) + 1;
	const next = await nextMessage(env, row, run, video, now);
	if (!next) return 'cannot';
	const claimed = await db
		.prepare(`UPDATE caption_jobs SET lost_resends = 1, updated_at = ? WHERE id = ? AND ${ACTIVE} AND status = ? AND updated_at = ? AND attempts = ? AND lost_resends = 0`)
		.bind(at, row.id, row.status, row.updated_at, row.attempts)
		.run();
	if ((claimed.meta?.changes ?? 0) === 0) return 'alive';
	try {
		await next.send();
	} catch (error) {
		await db.prepare('UPDATE caption_jobs SET lost_resends = 0, updated_at = ? WHERE id = ? AND updated_at = ? AND attempts = ?').bind(row.updated_at, row.id, at, row.attempts).run();
		// The track it translates is gone: no next try helps
		if (error instanceof CaptionJobHttpError && error.status < 500) return 'cannot';
		throw error;
	}
	// Through `failed`, in one transaction: the job's history then has the lost run with its reason, and the new one
	const [failed] = await db.batch([
		db
			.prepare(`UPDATE caption_jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND ${ACTIVE} AND status = ? AND updated_at = ? AND attempts = ?`)
			.bind(CAPTION_JOB_STALLED, at, row.id, row.status, at, row.attempts),
		db
			.prepare('UPDATE caption_jobs SET status = ?, audio_manifest_key = ?, error = NULL, finished_at = NULL, attempts = ? WHERE id = ? AND changes() > 0')
			.bind(next.status, next.manifest, run, row.id),
	]);
	// It said something in that moment: it goes on, and the message just sent is refused
	if ((failed?.meta?.changes ?? 0) === 0) return 'alive';
	logger.info('[CaptionJobs] A silent job was sent again', { jobId: row.id, videoId: row.video_id, status: row.status, silentSince: row.updated_at, run });
	return 'resent';
}

/** The jobs that are lost now, a page of them. Reads idx_caption_jobs_lost: nothing when every job is well. */
async function lostJobs(env: CaptionJobsEnv, now: Date): Promise<Array<{ id: string; video_id: string }>> {
	const rows = await (env.SEARCH_DB as D1Database)
		.prepare(
			`SELECT id, video_id FROM caption_jobs INDEXED BY idx_caption_jobs_lost
			 WHERE ${ACTIVE} AND status IN ('queued', 'waiting_budget', 'extracting', 'transcribing', 'translating', 'postprocessing')
			   AND updated_at < ?1 AND ${captionJobLostSql('caption_jobs', ['?1', '?2', '?3'])}
			 ORDER BY updated_at LIMIT ?4`,
		)
		.bind(...captionJobLostCutoffs(now.getTime()), LOST_JOBS_PER_RUN)
		.all<{ id: string; video_id: string }>();
	return rows.results ?? [];
}

/** Once a minute. One job that cannot be looked after does not keep the others waiting; it is reported and tried again. */
export async function sweepLostCaptionJobs(env: SweepEnv, ctx: Ctx, now = new Date()): Promise<{ resent: number; ended: number }> {
	const out = { resent: 0, ended: 0 };
	if (!env.SEARCH_DB || !env.videos) return out;
	const videos = new R2Repository<VideoObject>(env.videos as R2Bucket);
	const failures: unknown[] = [];
	for (const job of await lostJobs(env, now)) {
		try {
			const outcome = await handleLostCaptionJob(env, job.id, await videos.getObject(job.video_id), ctx, now);
			if (outcome !== 'alive') out[outcome]++;
		} catch (error) {
			failures.push(error);
			logger.error('[CaptionJobs] Could not look after a silent job', { jobId: job.id, videoId: job.video_id, error: error instanceof Error ? error.message : String(error) });
		}
	}
	if (out.resent || out.ended) logger.info('[CaptionJobs] Silent jobs swept', out);
	if (failures.length) throw failures[0];
	return out;
}
