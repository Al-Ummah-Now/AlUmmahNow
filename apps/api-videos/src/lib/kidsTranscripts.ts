/**
 * The kids check's own transcripts. The check needs to know what is said, and most videos were never transcribed by
 * us, so it asks for a transcript here (POST /internal/kids-check/:id/transcript, from the processor) and waits.
 *
 * It is an ordinary caption job with origin `kids_check` (lib/captions/jobs.ts): the platform's caption budget pays, it
 * goes after every job a person started, it backs off and flags the admin like the others. What it hears is written to
 * a file only the check reads (KidsTranscriptFile), so nothing is published, drafted, translated or announced.
 *
 * One transcript per video and media: a job that failed is not asked for again until a person says "Check again" or
 * Retry, or the video plays other media. A transcript of media that plays again is still there and is read, not made.
 */
import {
	KIDS_CHECK_REQUESTER,
	editedMediaOf,
	KIDS_TRANSCRIPT_LOST_MS,
	KIDS_TRANSCRIPT_LOST_WAITING_MS,
	forgetKidsTranscript,
	getKidsCheck,
	kidsTranscriptsWaitForBudget,
	unneededKidsTranscripts,
	wakeKidsTranscripts,
	type KidsTranscriptAnswer,
	type SearchDb,
	type VideoObject,
} from '@al-ummah/shared-types';
import { firstGuessLanguage } from './captions/auto';
import { CaptionJobHttpError, cancelJob, finishJob, flagAdmin, readCaptionSettings, readJob, requestCaptionJob, videoDurationSeconds, type CaptionJobsEnv } from './captions/jobs';
import { transcriptionOn } from './features';
import { logger } from './logger';

/** Jobs of ours at once. Taking a video's sound out costs transcoder time the caption budget does not count. */
export const KIDS_TRANSCRIPTS_AT_ONCE = 8;

const ACTIVE = "status NOT IN ('ready', 'failed', 'cancelled')";

interface JobFacts {
	id: string;
	status: string;
	kids_media: string | null;
	minutes_reserved: number;
	finished_at: string | null;
	updated_at: string;
}
type Ctx = { waitUntil(p: Promise<unknown>): void } | undefined;

const FACTS = 'id, status, kids_media, minutes_reserved, finished_at, updated_at';

/** What an admin allows now: the Features page's switch, the monthly budget and the longest video. */
async function readLimits(env: CaptionJobsEnv) {
	const settings = await readCaptionSettings(env);
	return { settings, on: await transcriptionOn(env as never), longest: settings.transcription.maxVideoMinutes };
}

/** Starts the video's transcript, or says what the check should do instead. Asking twice starts one job. */
export async function kidsTranscript(env: CaptionJobsEnv, video: VideoObject, ctx?: Ctx, now = new Date()): Promise<KidsTranscriptAnswer> {
	const db = env.SEARCH_DB as D1Database;
	const media = editedMediaOf(video as object);
	const { settings, on, longest } = await readLimits(env);
	// Whoever asked for a transcription that is at work now: it is waited for, never doubled. Which jobs are not worth
	// waiting for is the same rule as in wakeKidsTranscripts, or a check would be woken every minute for nothing
	const active = await db.prepare(`SELECT ${FACTS} FROM caption_jobs WHERE video_id = ? AND kind = 'transcribe' AND ${ACTIVE} ORDER BY created_at LIMIT 20`).bind(video.id).all<JobFacts>();
	for (const job of active.results ?? []) {
		const forBudget = job.status === 'waiting_budget';
		const lost = now.getTime() - Date.parse(job.updated_at) > (forBudget ? KIDS_TRANSCRIPT_LOST_WAITING_MS : KIDS_TRANSCRIPT_LOST_MS);
		// Someone else's job that is lost, or waits for a budget that is 0, never says anything: ours goes ahead
		if (job.kids_media === null) {
			if (lost || (forBudget && !on)) continue;
			return { state: 'waiting', jobId: job.id };
		}
		if (job.kids_media === media) {
			if (lost) {
				await finishJob(env, job.id, { outcome: 'failed', error: 'transcription_failed' }, ctx, now);
				flagAdmin(env, ctx, (await readJob(env, job.id))!, 'The job stopped answering');
				return { state: 'failed', jobId: job.id };
			}
			const tooLong = longest !== null && job.minutes_reserved > longest;
			if (!forBudget || (on && !tooLong)) return { state: 'waiting', jobId: job.id };
		}
		// Ours, but of media the video no longer plays, or waiting for a budget it may not have any more
		if (!(await stop(env, video.id, job.id, now))) return { state: 'waiting', jobId: job.id };
	}

	const row = await getKidsCheck(db as unknown as SearchDb, video.id);
	const last = await db.prepare(`SELECT ${FACTS} FROM caption_jobs WHERE video_id = ? AND kids_media = ? ORDER BY created_at DESC LIMIT 1`).bind(video.id, media).first<JobFacts>();
	if (last?.finished_at && Date.parse(last.finished_at) > Number(row?.transcript_from ?? 0)) {
		// One we stopped ourselves was no attempt (`stop` took it off the row)
		const stopped = last.status === 'cancelled' && row?.transcript_job !== last.id;
		if (!stopped) return { state: 'failed', jobId: last.id };
	}

	if (!on) return { state: 'off', why: 'switched_off' };
	const seconds = videoDurationSeconds(video);
	if (!seconds || (video.uploadStatus && video.uploadStatus !== 'ready')) return { state: 'off', why: 'not_ready' };
	if (longest !== null && seconds > longest * 60) return { state: 'off', why: 'too_long' };

	try {
		const out = await requestCaptionJob(env, { video, userId: KIDS_CHECK_REQUESTER, roles: null, language: firstGuessLanguage(video, settings), replace: false, waive: true, detect: true, origin: 'kids_check', atMost: KIDS_TRANSCRIPTS_AT_ONCE }, now);
		if (!('job' in out)) throw new Error('The transcript was refused');
		if (!out.existing) logger.info('[KidsCheck] Transcript started', { videoId: video.id, jobId: out.job.id });
		return { state: 'waiting', jobId: out.job.id };
	} catch (error) {
		if (error instanceof CaptionJobHttpError && error.code === 'in_line') return { state: 'in_line' };
		throw error;
	}
}

/** Stops one of our jobs, which then counts as never asked for. False: it is just being written, so it ends by itself in a moment. */
async function stop(env: CaptionJobsEnv, videoId: string, jobId: string, now: Date): Promise<boolean> {
	try {
		if ((await cancelJob(env, videoId, jobId, now)).status !== 'cancelled') return false;
	} catch (error) {
		if (error instanceof CaptionJobHttpError && (error.code === 'job_finishing' || error.code === 'job_not_found')) return false;
		throw error;
	}
	await forgetKidsTranscript(env.SEARCH_DB as unknown as SearchDb, jobId, videoId);
	return true;
}

/**
 * Once a minute, before the due checks are sent: stops jobs of ours no check waits for any more, then wakes the checks
 * whose transcript ended and the next ones in line. Indexed reads of few rows; nothing at work reads nothing.
 */
export async function sweepKidsTranscripts(env: CaptionJobsEnv, now = new Date()): Promise<{ stopped: number; woken: number }> {
	const db = env.SEARCH_DB as unknown as SearchDb;
	let stopped = 0;
	for (const job of await unneededKidsTranscripts(db)) {
		if (await stop(env, job.videoId, job.id, now)) stopped++;
	}
	const limits = (await kidsTranscriptsWaitForBudget(db)) ? await readLimits(env) : undefined;
	const woken = await wakeKidsTranscripts(db, KIDS_TRANSCRIPTS_AT_ONCE, now.getTime(), limits);
	if (stopped || woken) logger.info('[KidsCheck] Transcripts swept', { stopped, woken });
	return { stopped, woken };
}
