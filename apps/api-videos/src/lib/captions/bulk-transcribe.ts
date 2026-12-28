/**
 * Bulk transcription of one channel, or of the videos chosen on it (shared-types bulk-transcribe.ts).
 *
 * One admin job per run goes through those videos page by page and keeps those without
 * captions (bulk_transcribe_videos; of chosen videos, also those that have some: a new version), then works through them a few at a time and starts each one's
 * ordinary caption job (jobs.ts requestCaptionJob): same minutes, refunds, daily budget wait and
 * Errors page item. Every video is checked again when its turn comes, so one captioned meanwhile is
 * left alone, a repeated step links the job it already started, and one that no longer fits in the
 * minutes left is recorded as skipped. Videos whose job could not be started are tried again twice;
 * then the run fails, which raises its Errors page item with Retry (lib/admin/jobs.ts).
 *
 * The jobs wait for the caption budget behind those started one at a time and take turns with other
 * creators' runs (processor budget-order.ts); a run of one chosen video is one of the former.
 *
 * The payer is the channel owner's tier and grants. Progress after that is each caption job's own,
 * read live from `caption_jobs`.
 */
import {
	CAPTION_UNPUBLISHED_FLAG,
	BULK_TRANSCRIBE_AUTO,
	BULK_TRANSCRIBE_FINAL_ERRORS,
	BULK_TRANSCRIBE_JOB,
	BULK_TRANSCRIBE_PAGE,
	BULK_TRANSCRIBE_STATES,
	BULK_TRANSCRIBE_STATUS_PAGE,
	ROLE_IDS,
	captionJobErrorOf,
	captionMinutesFor,
	isShortOrFlag,
	isSuperAdmin,
	resolveNeedsAction,
	type AdminJob,
	type BulkTranscribeCandidate,
	type BulkTranscribeItem,
	type BulkTranscribePreview,
	type BulkTranscribeOutcome,
	type BulkTranscribeRun,
	type BulkTranscribeState,
	type ErrorReporterEnv,
	type VideoObject,
} from '@al-ummah/shared-types';
import { adminJobFailedKey, createExclusiveJob, currentJob, flagAdminJobFailed, getJob, type JobEnv, type JobOutcome } from '../admin/jobs';
import { canOnVideo, memoChannels, type AccessChannel } from '../channelAccess';
import { transcriptionOn, type FeaturesEnv } from '../features';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { channelVideosAfter, type ChannelVideoPlace } from '../search/ownership';
import { sha256Hex } from '../translate/inline';
import { firstGuessLanguage } from './auto';
import { hasCaptions as hasVersions } from './versionAdopt';
import { CaptionJobHttpError, readCaptionSettings, requestCaptionJob, videoDurationSeconds, type CaptionJobsEnv, type CaptionSettings } from './jobs';
import { captionSubject, readUsage } from './minutes';

/** Videos one queued step starts */
const STEP = 10;
/** Times a video whose job could not be started is tried before the run fails */
const ROUNDS = 3;
const ROUND_DELAY_SECONDS = 60;

export type BulkTranscribeEnv = Omit<JobEnv & CaptionJobsEnv, 'subtitles'> & { videos: R2Bucket; channels: R2Bucket; subtitles: R2Bucket };

interface Params {
	/** Only these videos; without it the whole channel */
	videoIds?: string[];
	/** `auto`, or the language chosen for every video */
	language: string;
	/** Started from the videos admin: the admin has no role on the channel */
	admin?: true;
	/** Started by a super admin on their own channel: Unlimited, as the preview said (the queued job has no token to read roles from) */
	superAdmin?: true;
	/** Where the run is in the channel: the last video looked at */
	after?: string;
	/** Every video of the channel was looked at */
	checked?: true;
	/** Times the videos that could not be started were tried again */
	round?: number;
}
const paramsOf = (job: AdminJob) => job.params as unknown as Params;
/** How a request's actor is kept in the run, and read back */
const actorParams = (who: BulkTranscribeActor) => ({ ...(who.admin ? { admin: true as const } : {}), ...(isSuperAdmin(who.roles) ? { superAdmin: true as const } : {}) });
const actorOf = (job: AdminJob): BulkTranscribeActor => ({ actorId: job.actorId, admin: paramsOf(job).admin, roles: paramsOf(job).superAdmin ? [ROLE_IDS.superAdmin] : null });
const ended = (job: Pick<AdminJob, 'status'>) => job.status === 'failed' || job.status === 'cancelled';
const working = (job: Pick<AdminJob, 'status'>) => !ended(job) && job.status !== 'succeeded';

const placeText = (place: ChannelVideoPlace) => `${place.createdAt}_${place.id}`;
function placeOf(cursor: string | undefined): ChannelVideoPlace | null {
	if (!cursor) return null;
	const cut = cursor.indexOf('_');
	return { createdAt: Number(cursor.slice(0, cut)), id: cursor.slice(cut + 1) };
}

/** Who asks, and whether as a videos admin (admin-api checked the super admin role) instead of through a channel role. */
export interface BulkTranscribeActor {
	actorId: string;
	admin?: boolean;
	/** The caller's site roles, when they are known (a request, not the queued job) */
	roles?: readonly string[] | null;
}

/** Whose minutes pay: always the channel owner's. A member's own site role gives the channel nothing. */
export function bulkTranscribePayer(channel: Pick<AccessChannel, 'userId'>, who: BulkTranscribeActor): Parameters<typeof captionSubject>[1] {
	const owner = String(channel.userId);
	if (who.admin) return { userId: owner };
	if (who.actorId === owner) return { userId: owner, roles: who.roles };
	return { userId: who.actorId, roles: [], channelOwnerId: owner };
}

const d1 = (env: BulkTranscribeEnv) => env.SEARCH_DB as unknown as D1Database;
const videoRepo = (env: BulkTranscribeEnv) => new R2Repository<VideoObject>(env.videos);

/** A caption track, a draft in any language, or the review's transcript being turned into one. */
async function hasCaptions(env: BulkTranscribeEnv, video: VideoObject): Promise<boolean> {
	if (video.hasSubtitles || video.subtitles?.length) return true;
	if (await hasVersions(env as never, video.id, undefined, { alsoWaiting: true })) return true;
	// A file in no track, as before versions; one that was taken down is nobody's captions
	const { objects } = await env.subtitles.list({ prefix: `${video.id}/`, delimiter: '/', include: ['customMetadata'] } as R2ListOptions);
	return objects.some((o) => /^[^/]+\.vtt$/.test(o.key.slice(video.id.length + 1)) && o.customMetadata?.[CAPTION_UNPUBLISHED_FLAG] !== '1');
}

/** The video's length when it can be transcribed now, else null. */
const readySeconds = (video: VideoObject): number | null =>
	video.isLive || (video.uploadStatus && video.uploadStatus !== 'ready') ? null : videoDurationSeconds(video);

/** The caption job at work on each video, of those that have one (a translation counts: it has captions on the way; the kids check's own does not). */
async function activeJobs(env: BulkTranscribeEnv, videoIds: string[]): Promise<Map<string, string>> {
	const { results } = await d1(env)
		.prepare("SELECT id, video_id FROM caption_jobs WHERE video_id IN (SELECT value FROM json_each(?)) AND kids_media IS NULL AND status NOT IN ('ready', 'failed', 'cancelled')")
		.bind(JSON.stringify(videoIds))
		.all<{ id: string; video_id: string }>();
	return new Map((results ?? []).map((r) => [r.video_id, r.id]));
}

/**
 * One page of the channel: its videos with no captions and nothing at work. Of videos somebody chose (`only`), also
 * those with captions. Null: the index can't be read.
 */
async function missingCaptions(env: BulkTranscribeEnv, channelId: string, cursor: string | undefined, only: readonly string[] | undefined) {
	const read = await channelVideosAfter(env as never, channelId, placeOf(cursor), BULK_TRANSCRIBE_PAGE + 1, only);
	if (!read) return null;
	const page = read.value.slice(0, BULK_TRANSCRIBE_PAGE);
	const repo = videoRepo(env);
	const [active, found] = await Promise.all([
		activeJobs(env, page.map((place) => place.id)),
		Promise.all(page.map(async (place) => {
			const video = await repo.getObject(place.id);
			return video && !video.isDeleted && video.channelId === channelId ? { video, place, seconds: readySeconds(video), captioned: !only && (await hasCaptions(env, video)) } : null;
		})),
	]);
	const videos = found.filter((item) => item !== null);
	return {
		missing: videos.filter((item) => !item.captioned && !active.has(item.video.id)),
		captioned: videos.filter((item) => item.captioned).length,
		inProgress: videos.filter((item) => !item.captioned && active.has(item.video.id)).length,
		checked: page.length,
		next: read.value.length > page.length ? placeText(page[page.length - 1]) : null,
		complete: read.complete,
	};
}

/** One page of the channel's videos: those without captions, what each takes, and the minutes left. Null: the index can't be read. */
export async function previewBulkTranscribe(env: BulkTranscribeEnv, channel: AccessChannel & { id: string }, who: BulkTranscribeActor, cursor?: string, videoIds?: readonly string[]): Promise<BulkTranscribePreview | null> {
	const [page, usage] = await Promise.all([
		missingCaptions(env, channel.id, cursor, videoIds),
		captionSubject(d1(env), bulkTranscribePayer(channel, who)).then((subject) => readUsage(d1(env), subject)),
	]);
	if (!page) return null;
	const items = page.missing.flatMap(({ video, seconds }): BulkTranscribeCandidate[] => (seconds ? [{
		videoId: video.id,
		title: video.title,
		...(video.titleLocalized ? { titleLocalized: video.titleLocalized as Record<string, string> } : {}),
		durationSeconds: seconds,
		minutes: captionMinutesFor(seconds, 1),
		isShort: isShortOrFlag(video as never),
	}] : []));
	return { usage, items, notReady: page.missing.length - items.length, captioned: page.captioned, inProgress: page.inProgress, checked: page.checked, nextCursor: page.next, indexComplete: page.complete };
}

const target = (channelId: string) => ({ kind: BULK_TRANSCRIBE_JOB, targetKind: 'channel' as const, targetId: channelId });

async function createRun(env: BulkTranscribeEnv, channelId: string, actorId: string, id: string, params: Params): Promise<{ job: AdminJob; existing: boolean }> {
	// The same press sent twice answers with its own run, whatever has started since
	const known = await getJob(env, id);
	if (known) return { job: known, existing: false };
	return createExclusiveJob(env, { ...target(channelId), id, actorId, params: { ...params } });
}

/** Starts a run over the whole channel or the chosen videos, or returns the one already at work on the channel. */
export async function startBulkTranscribe(env: BulkTranscribeEnv, channelId: string, who: BulkTranscribeActor, input: { operationId: string; language: string; videoIds?: string[] }) {
	const id = await sha256Hex(JSON.stringify([BULK_TRANSCRIBE_JOB, channelId, who.actorId, input.operationId]));
	return createRun(env, channelId, who.actorId, id, { language: input.language, ...(input.videoIds ? { videoIds: input.videoIds } : {}), ...actorParams(who) });
}

/** The named run of the channel, or its run at work, or its last one. */
export async function findBulkTranscribe(env: BulkTranscribeEnv, channelId: string, jobId?: string): Promise<AdminJob | null> {
	if (!jobId) return currentJob(env, target(channelId));
	const job = await getJob(env, jobId);
	return job?.kind === BULK_TRANSCRIBE_JOB && job.targetId === channelId ? job : null;
}

/**
 * Each video of a run with its live state, as a table to count and page over: what the run decided
 * (`v.status`), or the state of the caption job it started. Binds whether the run ended early (its
 * state, else null), then the job's id.
 */
const ROWS = `WITH run AS (SELECT ? AS ended), rows AS (
	SELECT v.video_id, v.video_created_at, v.status AS outcome, v.caption_job_id, c.language, c.detect_language, c.progress_total, c.error, c.status AS job_status,
		CASE
			-- Not reached, or to be tried again: waiting while the run goes on
			WHEN v.status IS NULL THEN COALESCE(run.ended, 'waiting')
			WHEN v.status = 'failed' THEN CASE WHEN run.ended IS NULL THEN 'waiting' ELSE 'failed' END
			WHEN v.status <> 'started' THEN v.status
			WHEN c.id IS NULL THEN 'unavailable'
			WHEN c.status IN ('queued', 'waiting_budget', 'ready', 'failed', 'cancelled') THEN c.status
			ELSE 'running'
		END AS state,
		CASE
			WHEN v.status IS NULL OR v.status = 'failed' THEN run.ended IS NOT NULL
			ELSE v.status = 'started' AND COALESCE(c.status, '') = 'failed' AND COALESCE(c.error, '') NOT IN (${BULK_TRANSCRIBE_FINAL_ERRORS.map((error) => `'${error}'`).join(', ')})
		END AS retryable
	FROM bulk_transcribe_videos v CROSS JOIN run LEFT JOIN caption_jobs c ON v.status = 'started' AND c.id = v.caption_job_id
	WHERE v.job_id = ?
)`;
const RANK = `CASE state ${BULK_TRANSCRIBE_STATES.map((state, i) => `WHEN '${state}' THEN ${i}`).join(' ')} END`;

interface StateRow {
	video_id: string;
	state: BulkTranscribeState;
	language: string | null;
	detect_language: number | null;
	progress_total: number | null;
	error: string | null;
}

const endedAs = (job: AdminJob) => (ended(job) ? job.status : null);

/** How many videos of the run are in each state, and how many Retry would start again. */
async function countStates(env: BulkTranscribeEnv, job: AdminJob) {
	const { results } = await d1(env).prepare(`${ROWS} SELECT state, COUNT(*) AS total, SUM(retryable) AS retryable FROM rows GROUP BY state`)
		.bind(endedAs(job), job.id).all<{ state: BulkTranscribeState; total: number; retryable: number }>();
	const counts = Object.fromEntries(BULK_TRANSCRIBE_STATES.map((state) => [state, 0])) as Record<BulkTranscribeState, number>;
	let total = 0;
	let retryable = 0;
	for (const row of results ?? []) {
		counts[row.state] = row.total;
		total += row.total;
		retryable += row.retryable;
	}
	return { counts, total, retryable };
}

/** The run as Studio and the videos admin show it: counts of every video, and one page of rows, problems first. */
export async function bulkTranscribeRun(env: BulkTranscribeEnv, job: AdminJob, offset = 0): Promise<BulkTranscribeRun> {
	const [{ counts, total, retryable }, { results }] = await Promise.all([
		countStates(env, job),
		d1(env).prepare(`${ROWS} SELECT * FROM rows ORDER BY ${RANK}, video_created_at DESC, video_id LIMIT ? OFFSET ?`)
			.bind(endedAs(job), job.id, BULK_TRANSCRIBE_STATUS_PAGE, offset).all<StateRow>(),
	]);
	const repo = videoRepo(env);
	const items = await Promise.all((results ?? []).map(async (row): Promise<BulkTranscribeItem> => {
		const video = await repo.getObject(row.video_id).catch(() => null);
		const shown = video && !video.isDeleted && video.channelId === job.targetId ? video : null;
		// A first guess until the first chunk is heard
		const guessing = row.detect_language && row.state !== 'ready' && !row.progress_total;
		return {
			videoId: row.video_id,
			title: shown?.title ?? null,
			...(shown?.titleLocalized ? { titleLocalized: shown.titleLocalized as Record<string, string> } : {}),
			state: row.state,
			language: guessing ? null : row.language,
			error: captionJobErrorOf('transcribe', row.error),
		};
	}));
	const checking = !paramsOf(job).checked;
	return {
		id: job.id,
		status: job.status,
		createdAt: job.createdAt,
		language: paramsOf(job).language,
		checking,
		total,
		counts,
		active: (checking && working(job)) || counts.waiting + counts.queued + counts.waiting_budget + counts.running > 0,
		retryable,
		items,
		nextOffset: offset + items.length < total ? offset + items.length : null,
	};
}

/**
 * Starts the failed videos of a run again, as a run that carries over what the first one settled; one
 * that ended before it was through the channel goes on from there. The minutes of a failed
 * transcription came back, so it is charged like a new one. Pressing it twice (or two members pressing
 * it) is one run; with nothing to retry the run is returned as it is.
 */
export async function retryBulkTranscribe(env: BulkTranscribeEnv, job: AdminJob, who: BulkTranscribeActor): Promise<{ job: AdminJob; existing: boolean }> {
	if (working(job)) return { job, existing: true };
	const { language, after, checked, videoIds } = paramsOf(job);
	if (checked && !(await countStates(env, job)).retryable) return { job, existing: true };
	const id = await sha256Hex(JSON.stringify([BULK_TRANSCRIBE_JOB, job.targetId, 'retry', job.id]));
	const known = await getJob(env, id);
	if (known) return { job: known, existing: false };
	// Before the run exists, so it never starts without them
	await d1(env).prepare(
		`INSERT OR IGNORE INTO bulk_transcribe_videos (job_id, video_id, video_created_at, status, caption_job_id)
		 ${ROWS} SELECT ?, video_id, video_created_at, CASE WHEN retryable THEN NULL ELSE outcome END, CASE WHEN retryable THEN NULL ELSE caption_job_id END FROM rows`,
	).bind(endedAs(job), job.id, id).run();
	const out = await createRun(env, job.targetId, who.actorId, id, { language, ...(videoIds ? { videoIds } : {}), ...(after ? { after } : {}), ...(checked ? { checked } : {}), ...actorParams(who) }).catch(async (error: unknown) => {
		// Two members at once: the other one's run has this id
		const winner = await getJob(env, id);
		if (!winner) throw error;
		return { job: winner, existing: true };
	});
	// Another run is at work on the channel: a later Retry copies these as they are then
	if (out.job.id !== id) await d1(env).prepare('DELETE FROM bulk_transcribe_videos WHERE job_id = ?').bind(id).run();
	// The run that took over answers for these videos now
	else resolveNeedsAction(env as ErrorReporterEnv, undefined, adminJobFailedKey(job.id));
	return out;
}

interface Settled {
	status: BulkTranscribeOutcome;
	captionJobId?: string;
}

async function startOne(env: BulkTranscribeEnv, job: AdminJob, videoId: string, settings: CaptionSettings, access: ReturnType<typeof memoChannels>, channel: AccessChannel): Promise<Settled> {
	const params = paramsOf(job);
	try {
		const video = await videoRepo(env).getObject(videoId);
		if (!video || video.isDeleted || video.channelId !== job.targetId) return { status: 'unavailable' };
		if (!params.admin && !(await canOnVideo(access, video as never, job.actorId, 'video.edit'))) return { status: 'unavailable' };
		// Started meanwhile, or by this step before it was cut off: this run follows that job
		const active = (await activeJobs(env, [videoId])).get(videoId);
		if (active) return { status: 'started', captionJobId: active };
		if (!params.videoIds && (await hasCaptions(env, video))) return { status: 'has_captions' };
		const seconds = readySeconds(video);
		if (!seconds) return { status: 'not_ready' };
		const payer = bulkTranscribePayer(channel, actorOf(job));
		const usage = await readUsage(d1(env), await captionSubject(d1(env), payer));
		// One video may go past the balance when a person starts it; a bulk run never does
		if (!usage.unlimited && (usage.remaining ?? 0) < captionMinutesFor(seconds, 1)) return { status: 'no_minutes' };
		const detect = params.language === BULK_TRANSCRIBE_AUTO;
		const out = await requestCaptionJob(env as unknown as CaptionJobsEnv, {
			video,
			userId: job.actorId,
			payer,
			language: detect ? firstGuessLanguage(video, settings) : params.language,
			detect,
			onlyIfNone: !params.videoIds,
			// A step that was cut off after it started the job finds that job, also when it ended since
			requestId: `${job.id}:${videoId}`,
			// One chosen video is an ordinary transcription, however it was started
			bulkRun: new Set(params.videoIds).size !== 1,
		});
		return 'refused' in out ? { status: 'no_minutes' } : { status: 'started', captionJobId: out.job.id };
	} catch (error) {
		const code = error instanceof CaptionJobHttpError ? error.code : null;
		if (code === 'draft_exists') return { status: 'has_captions' };
		if (code === 'video_not_ready') return { status: 'not_ready' };
		logger.warn('[BulkTranscribe] Could not start a video', { videoId, jobId: job.id, error: code ?? error });
		return { status: 'failed' };
	}
}

/** Adds the next page of the channel's videos without captions to the run; returns the place to go on from, null at the end. */
async function findMore(env: BulkTranscribeEnv, job: AdminJob): Promise<string | null> {
	const page = await missingCaptions(env, job.targetId, paramsOf(job).after, paramsOf(job).videoIds);
	if (!page) throw new Error('The channel’s video index cannot be read right now');
	// A video still processing has nothing to transcribe yet: the preview says so, and a later run takes it
	const found = page.missing.filter((item) => item.seconds).map(({ place }) => place);
	if (found.length) {
		await d1(env).prepare(
			`INSERT OR IGNORE INTO bulk_transcribe_videos (job_id, video_id, video_created_at)
			 SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.createdAt') FROM json_each(?)`,
		).bind(job.id, JSON.stringify(found)).run();
	}
	return page.next;
}

/** The run's next videos: those not reached yet, then those that could not be started in an earlier round. */
async function nextVideos(env: BulkTranscribeEnv, jobId: string, round: number): Promise<string[]> {
	const read = async (which: string, ...binds: unknown[]) => (await d1(env)
		.prepare(`SELECT video_id FROM bulk_transcribe_videos WHERE job_id = ? AND ${which} ORDER BY video_created_at DESC, video_id LIMIT ${STEP}`)
		.bind(jobId, ...binds).all<{ video_id: string }>()).results.map((row) => row.video_id);
	const fresh = await read('status IS NULL');
	return fresh.length ? fresh : read("status = 'failed' AND tries <= ?", round);
}

export async function runBulkTranscribe(env: BulkTranscribeEnv, job: AdminJob): Promise<JobOutcome> {
	const params = paramsOf(job);
	const round = params.round ?? 0;
	/** Ends the run as failed, with its Errors page item; Retry goes on from here */
	const fail = async (reason: string): Promise<JobOutcome> => {
		await d1(env).prepare("UPDATE bulk_transcribe_videos SET tries = 0 WHERE job_id = ? AND status = 'failed'").bind(job.id).run();
		flagAdminJobFailed(env, job, reason);
		return { dependencyFailed: reason, params: { ...params, round: 0 }, result: {} };
	};
	const access = memoChannels(env as never);
	const object = await access.channels?.get(job.targetId);
	const channel = object ? ((await object.json()) as AccessChannel & { isDeleted?: boolean }) : null;
	if (!channel || channel.isDeleted) {
		await d1(env).prepare("UPDATE bulk_transcribe_videos SET status = 'unavailable' WHERE job_id = ? AND (status IS NULL OR status = 'failed')").bind(job.id).run();
		return { done: true };
	}
	if (!(await transcriptionOn(env as unknown as FeaturesEnv))) return fail('Transcription is switched off or not set up; nothing more was started');

	if (!params.checked) {
		const next = await findMore(env, job);
		return { done: false, params: next ? { ...params, after: next } : { ...params, after: undefined, checked: true } };
	}

	const settings = await readCaptionSettings(env as unknown as CaptionJobsEnv);
	const todo = await nextVideos(env, job.id, round);
	// One at a time: each start changes the minutes the next one is checked against
	for (const videoId of todo) {
		const { status, captionJobId } = await startOne(env, job, videoId, settings, access, channel);
		await d1(env).prepare("UPDATE bulk_transcribe_videos SET status = ?, caption_job_id = ?, tries = tries + (? = 'failed') WHERE job_id = ? AND video_id = ?")
			.bind(status, captionJobId ?? null, status, job.id, videoId).run();
	}
	if ((await nextVideos(env, job.id, round)).length) return { done: false, params: job.params };
	const { results } = await d1(env).prepare('SELECT status, COUNT(*) AS total FROM bulk_transcribe_videos WHERE job_id = ? GROUP BY status').bind(job.id).all<{ status: string; total: number }>();
	const totals = Object.fromEntries(results.map((row) => [row.status, row.total]));
	if (!totals.failed) {
		resolveNeedsAction(env as ErrorReporterEnv, undefined, adminJobFailedKey(job.id));
		logger.info('[BulkTranscribe] Run finished', { jobId: job.id, channelId: job.targetId, ...totals });
		return { done: true, result: totals };
	}
	if (round + 1 < ROUNDS) return { done: false, params: { ...params, round: round + 1 }, delaySeconds: ROUND_DELAY_SECONDS };
	return fail(`The transcription of ${totals.failed} videos could not be started`);
}
