/**
 * "Transcribe videos without captions" on one channel (shared-types bulk-transcribe.ts).
 *
 * One admin job per run works through the confirmed videos a few at a time and starts each one's
 * ordinary caption job (jobs.ts requestCaptionJob): same minutes, refunds, daily budget wait and
 * Errors page item. Every video is checked again when its turn comes, so one captioned meanwhile is
 * left alone, a repeated step links the job it already started, and one that no longer fits in the
 * minutes left is recorded as skipped. Videos whose job could not be started are tried again twice;
 * then the run fails, which raises its Errors page item with Retry (lib/admin/jobs.ts).
 *
 * The payer is the channel owner's tier and grants. Progress after that is each caption job's own,
 * read live from `caption_jobs`.
 */
import {
	BULK_TRANSCRIBE_AUTO,
	BULK_TRANSCRIBE_FINAL_ERRORS,
	BULK_TRANSCRIBE_JOB,
	BULK_TRANSCRIBE_PREVIEW_PAGE,
	BULK_TRANSCRIBE_STATES,
	BULK_TRANSCRIBE_STATUS_PAGE,
	bulkTranscribeStateOf,
	captionMinutesFor,
	isShortOrFlag,
	resolveNeedsAction,
	type AdminJob,
	type BulkTranscribeCandidate,
	type BulkTranscribeItem,
	type BulkTranscribePreview,
	type BulkTranscribeResultItem,
	type BulkTranscribeRun,
	type BulkTranscribeState,
	type CaptionJobError,
	type ErrorReporterEnv,
	type VideoObject,
} from '@al-ummah/shared-types';
import { adminJobFailedKey, createExclusiveJob, currentJob, flagAdminJobFailed, getJob, type JobEnv, type JobOutcome } from '../admin/jobs';
import { canOnVideo, memoChannels, type AccessChannel } from '../channelAccess';
import { transcriptionOn, type FeaturesEnv } from '../features';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { channelContentIds } from '../search/ownership';
import { sha256Hex } from '../translate/inline';
import { firstGuessLanguage } from './auto';
import { listClaims } from './claim';
import { CaptionJobHttpError, readCaptionSettings, requestCaptionJob, toJob, videoDurationSeconds, type CaptionJobsEnv, type CaptionSettings, type JobRow } from './jobs';
import { captionSubject, readUsage } from './minutes';

/** Videos one queued step starts */
const STEP = 10;
/** Times a video whose job could not be started is tried before the run fails */
const ROUNDS = 3;
const ROUND_DELAY_SECONDS = 60;

export type BulkTranscribeEnv = Omit<JobEnv & CaptionJobsEnv, 'subtitles'> & { videos: R2Bucket; channels: R2Bucket; subtitles: R2Bucket };

interface Params {
	videoIds: string[];
	/** `auto`, or the language chosen for every video */
	language: string;
	/** Started from the videos admin: the admin has no role on the channel */
	admin?: true;
	/** A retry: what the run before it settled */
	prior?: BulkTranscribeResultItem[];
	round?: number;
}
const paramsOf = (job: AdminJob) => job.params as unknown as Params;
const resultOf = (job: AdminJob) => (job.result?.items as BulkTranscribeResultItem[] | undefined) ?? [];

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
	const { objects } = await env.subtitles.list({ prefix: `${video.id}/` });
	if (objects.some((o) => o.key.startsWith(`${video.id}/drafts/`) || /^[^/]+\.vtt$/.test(o.key.slice(video.id.length + 1)))) return true;
	if (!objects.some((o) => o.key.startsWith(`${video.id}/claims/`))) return false;
	return (await listClaims(env.subtitles, video.id)).some((claim) => claim.status === 'queued');
}

/** The video's length when it can be transcribed now, else null. */
const readySeconds = (video: VideoObject): number | null =>
	video.isLive || (video.uploadStatus && video.uploadStatus !== 'ready') ? null : videoDurationSeconds(video);

/** The caption job at work on each video, of those that have one (a translation counts: it has captions on the way). */
async function activeJobs(env: BulkTranscribeEnv, videoIds: string[]): Promise<Map<string, string>> {
	const { results } = await d1(env)
		.prepare("SELECT id, video_id FROM caption_jobs WHERE video_id IN (SELECT value FROM json_each(?)) AND status NOT IN ('ready', 'failed', 'cancelled')")
		.bind(JSON.stringify(videoIds))
		.all<{ id: string; video_id: string }>();
	return new Map((results ?? []).map((r) => [r.video_id, r.id]));
}

/** One page of the channel's videos: those without captions, what each takes, and the minutes left. Null: the index can't be read. */
export async function previewBulkTranscribe(env: BulkTranscribeEnv, channel: AccessChannel & { id: string }, who: BulkTranscribeActor, cursor?: string): Promise<BulkTranscribePreview | null> {
	const offset = Number(cursor ?? 0);
	const read = await channelContentIds(env as never, { channelId: channel.id, status: 'all', sort: 'newest', limit: BULK_TRANSCRIBE_PREVIEW_PAGE + 1, offset });
	if (!read) return null;
	const ids = read.value.slice(0, BULK_TRANSCRIBE_PREVIEW_PAGE);
	const repo = videoRepo(env);
	const [usage, active, rows] = await Promise.all([
		captionSubject(d1(env), bulkTranscribePayer(channel, who)).then((subject) => readUsage(d1(env), subject)),
		activeJobs(env, ids),
		Promise.all(ids.map(async (id) => {
			const video = await repo.getObject(id);
			return video && !video.isDeleted && video.channelId === channel.id && !(await hasCaptions(env, video)) ? video : null;
		})),
	]);
	const missing = rows.filter((video): video is VideoObject => !!video && !active.has(video.id));
	const items = missing.flatMap((video): BulkTranscribeCandidate[] => {
		const seconds = readySeconds(video);
		if (!seconds) return [];
		return [{
			videoId: video.id,
			title: video.title,
			...(video.titleLocalized ? { titleLocalized: video.titleLocalized as Record<string, string> } : {}),
			durationSeconds: seconds,
			minutes: captionMinutesFor(seconds, 1),
			isShort: isShortOrFlag(video as never),
		}];
	});
	return {
		usage,
		items,
		notReady: missing.length - items.length,
		checked: ids.length,
		nextCursor: read.value.length > ids.length ? String(offset + ids.length) : null,
		indexComplete: read.complete,
	};
}

const target = (channelId: string) => ({ kind: BULK_TRANSCRIBE_JOB, targetKind: 'channel' as const, targetId: channelId });

async function createRun(env: BulkTranscribeEnv, channelId: string, actorId: string, id: string, params: Params): Promise<{ job: AdminJob; existing: boolean }> {
	// The same press sent twice answers with its own run, whatever has started since
	const known = await getJob(env, id);
	if (known) return { job: known, existing: false };
	return createExclusiveJob(env, { ...target(channelId), id, actorId, params: { ...params } });
}

/** Starts a run over the confirmed videos, or returns the one already at work on the channel. */
export async function startBulkTranscribe(env: BulkTranscribeEnv, channelId: string, who: BulkTranscribeActor, input: { operationId: string; language: string; videoIds: string[] }) {
	const id = await sha256Hex(JSON.stringify([BULK_TRANSCRIBE_JOB, channelId, who.actorId, input.operationId]));
	return createRun(env, channelId, who.actorId, id, { videoIds: [...new Set(input.videoIds)], language: input.language, ...(who.admin ? { admin: true } : {}) });
}

/** The named run of the channel, or its run at work, or its last one. */
export async function findBulkTranscribe(env: BulkTranscribeEnv, channelId: string, jobId?: string): Promise<AdminJob | null> {
	if (!jobId) return currentJob(env, target(channelId));
	const job = await getJob(env, jobId);
	return job?.kind === BULK_TRANSCRIBE_JOB && job.targetId === channelId ? job : null;
}

interface Row extends BulkTranscribeResultItem {
	state: BulkTranscribeState;
	language: string | null;
	error: CaptionJobError | null;
	retryable: boolean;
}

/** Every video of the run with its live state. */
async function rowsOf(env: BulkTranscribeEnv, job: AdminJob): Promise<Row[]> {
	const params = paramsOf(job);
	const settled = new Map(resultOf(job).map((item) => [item.videoId, item]));
	const items = [...(params.prior ?? []), ...params.videoIds.map((videoId) => settled.get(videoId) ?? { videoId, status: null })];
	const ids = items.flatMap((item) => ('captionJobId' in item && item.captionJobId ? [item.captionJobId] : []));
	const live = new Map<string, JobRow>();
	if (ids.length) {
		const { results } = await d1(env).prepare('SELECT * FROM caption_jobs WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).all<JobRow>();
		for (const row of results ?? []) live.set(row.id, row);
	}
	const ended = job.status === 'failed' || job.status === 'cancelled' ? job.status : null;
	return items.map((item): Row => {
		const base = { videoId: item.videoId, language: null, error: null, retryable: false };
		// Not reached before the run ended: Retry goes on with it
		if (item.status === null) return { ...base, status: 'failed', state: ended ?? 'waiting', retryable: !!ended };
		const row = 'captionJobId' in item && item.captionJobId ? live.get(item.captionJobId) : undefined;
		if (item.status !== 'started') {
			// A video still to be tried again by this run is waiting, not failed
			if (item.status === 'failed') return { ...base, ...item, state: ended || job.status === 'succeeded' ? 'failed' : 'waiting', retryable: !!ended };
			return { ...base, ...item, state: item.status };
		}
		if (!row) return { ...base, ...item, state: 'unavailable' };
		const caption = toJob(row);
		const guessing = caption.detectLanguage && caption.status !== 'ready' && !caption.progress;
		return {
			...base,
			...item,
			state: bulkTranscribeStateOf(caption.status),
			language: guessing ? null : caption.language,
			error: caption.error,
			retryable: caption.status === 'failed' && !(caption.error && BULK_TRANSCRIBE_FINAL_ERRORS.includes(caption.error)),
		};
	});
}

/** The run as Studio and the videos admin show it: counts of every video, and one page of rows, problems first. */
export async function bulkTranscribeRun(env: BulkTranscribeEnv, job: AdminJob, offset = 0): Promise<BulkTranscribeRun> {
	const rows = await rowsOf(env, job);
	const counts = Object.fromEntries(BULK_TRANSCRIBE_STATES.map((state) => [state, 0])) as Record<BulkTranscribeState, number>;
	for (const row of rows) counts[row.state] += 1;
	const sorted = rows
		.map((row, index) => ({ row, index, rank: BULK_TRANSCRIBE_STATES.indexOf(row.state) }))
		.sort((a, b) => a.rank - b.rank || a.index - b.index)
		.map(({ row }) => row);
	const repo = videoRepo(env);
	const items = await Promise.all(sorted.slice(offset, offset + BULK_TRANSCRIBE_STATUS_PAGE).map(async ({ videoId, state, language, error }): Promise<BulkTranscribeItem> => {
		const video = await repo.getObject(videoId).catch(() => null);
		const shown = video && !video.isDeleted && video.channelId === job.targetId ? video : null;
		return { videoId, title: shown?.title ?? null, ...(shown?.titleLocalized ? { titleLocalized: shown.titleLocalized as Record<string, string> } : {}), state, language, error };
	}));
	return {
		id: job.id,
		status: job.status,
		createdAt: job.createdAt,
		language: paramsOf(job).language,
		total: rows.length,
		counts,
		active: counts.waiting + counts.queued + counts.waiting_budget + counts.running > 0,
		retryable: rows.filter((row) => row.retryable).length,
		items,
		nextOffset: offset + items.length < rows.length ? offset + items.length : null,
	};
}

/**
 * Starts the failed videos of a run again, as a run that carries over what the first one settled.
 * The minutes of a failed transcription came back, so it is charged like a new one. Pressing it twice
 * (or two members pressing it) is one run; with nothing to retry the run is returned as it is.
 */
export async function retryBulkTranscribe(env: BulkTranscribeEnv, job: AdminJob, who: BulkTranscribeActor): Promise<{ job: AdminJob; existing: boolean }> {
	if (['queued', 'running', 'retrying'].includes(job.status)) return { job, existing: true };
	const rows = await rowsOf(env, job);
	const again = rows.filter((row) => row.retryable).map((row) => row.videoId);
	if (!again.length) return { job, existing: true };
	const prior = rows.filter((row) => !row.retryable).map(({ videoId, status, captionJobId }): BulkTranscribeResultItem => ({ videoId, status, ...(captionJobId ? { captionJobId } : {}) }));
	const id = await sha256Hex(JSON.stringify([BULK_TRANSCRIBE_JOB, job.targetId, 'retry', job.id]));
	const out = await createRun(env, job.targetId, who.actorId, id, { videoIds: again, language: paramsOf(job).language, prior, ...(who.admin ? { admin: true } : {}) }).catch(async (error: unknown) => {
		// Two members at once: the other one's run has this id
		const winner = await getJob(env, id);
		if (!winner) throw error;
		return { job: winner, existing: true };
	});
	// The run that took over answers for these videos now
	resolveNeedsAction(env as ErrorReporterEnv, undefined, adminJobFailedKey(job.id));
	return out;
}

async function startOne(env: BulkTranscribeEnv, job: AdminJob, videoId: string, settings: CaptionSettings, access: ReturnType<typeof memoChannels>, channel: AccessChannel): Promise<BulkTranscribeResultItem> {
	const params = paramsOf(job);
	const who: BulkTranscribeActor = { actorId: job.actorId, admin: params.admin };
	try {
		const video = await videoRepo(env).getObject(videoId);
		if (!video || video.isDeleted || video.channelId !== job.targetId) return { videoId, status: 'unavailable' };
		if (!params.admin && !(await canOnVideo(access, video as never, job.actorId, 'video.edit'))) return { videoId, status: 'unavailable' };
		// Started meanwhile, or by this step before it was cut off: this run follows that job
		const active = (await activeJobs(env, [videoId])).get(videoId);
		if (active) return { videoId, status: 'started', captionJobId: active };
		if (await hasCaptions(env, video)) return { videoId, status: 'has_captions' };
		const seconds = readySeconds(video);
		if (!seconds) return { videoId, status: 'not_ready' };
		const payer = bulkTranscribePayer(channel, who);
		const usage = await readUsage(d1(env), await captionSubject(d1(env), payer));
		// One video may go past the balance when a person starts it; a bulk run never does
		if (!usage.unlimited && (usage.remaining ?? 0) < captionMinutesFor(seconds, 1)) return { videoId, status: 'no_minutes' };
		const detect = params.language === BULK_TRANSCRIBE_AUTO;
		const out = await requestCaptionJob(env as unknown as CaptionJobsEnv, {
			video,
			userId: job.actorId,
			payer,
			language: detect ? firstGuessLanguage(video, settings) : params.language,
			detect,
			replace: false,
		});
		return 'refused' in out ? { videoId, status: 'no_minutes' } : { videoId, status: 'started', captionJobId: out.job.id };
	} catch (error) {
		const code = error instanceof CaptionJobHttpError ? error.code : null;
		if (code === 'draft_exists') return { videoId, status: 'has_captions' };
		if (code === 'video_not_ready') return { videoId, status: 'not_ready' };
		logger.warn('[BulkTranscribe] Could not start a video', { videoId, jobId: job.id, error: code ?? error });
		return { videoId, status: 'failed' };
	}
}

export async function runBulkTranscribe(env: BulkTranscribeEnv, job: AdminJob): Promise<JobOutcome> {
	const params = paramsOf(job);
	const round = params.round ?? 0;
	let items = resultOf(job);
	/** Ends the run as failed, with its Errors page item; Retry goes on from here */
	const fail = (reason: string): JobOutcome => {
		flagAdminJobFailed(env, job, reason);
		return { dependencyFailed: reason, params: { ...params, round: 0 }, result: { items } };
	};
	const access = memoChannels(env as never);
	const object = await access.channels?.get(job.targetId);
	const channel = object ? ((await object.json()) as AccessChannel & { isDeleted?: boolean }) : null;
	if (!channel || channel.isDeleted) {
		const known = new Set(items.map((item) => item.videoId));
		return { done: true, result: { items: [...items, ...params.videoIds.filter((id) => !known.has(id)).map((videoId) => ({ videoId, status: 'unavailable' }))] } };
	}
	if (!(await transcriptionOn(env as unknown as FeaturesEnv))) return fail('Transcription is switched off or not set up; nothing more was started');

	const settled = new Set(items.map((item) => item.videoId));
	let todo = params.videoIds.filter((id) => !settled.has(id));
	if (!todo.length) {
		// Every video had its turn: another one for those that could not be started
		todo = items.filter((item) => item.status === 'failed').map((item) => item.videoId);
		items = items.filter((item) => item.status !== 'failed');
	}
	const settings = await readCaptionSettings(env as unknown as CaptionJobsEnv);
	// One at a time: each start changes the minutes the next one is checked against
	for (const videoId of todo.slice(0, STEP)) items = [...items, await startOne(env, job, videoId, settings, access, channel)];
	if (todo.length > STEP) return { done: false, params: job.params, result: { items } };
	const failed = items.filter((item) => item.status === 'failed').length;
	if (!failed) {
		resolveNeedsAction(env as ErrorReporterEnv, undefined, adminJobFailedKey(job.id));
		logger.info('[BulkTranscribe] Run finished', { jobId: job.id, channelId: job.targetId, started: items.filter((item) => item.status === 'started').length, videos: items.length });
		return { done: true, result: { items } };
	}
	if (round + 1 < ROUNDS) return { done: false, params: { ...params, round: round + 1 }, result: { items }, delaySeconds: ROUND_DELAY_SECONDS };
	return fail(`The transcription of ${failed} videos could not be started`);
}
