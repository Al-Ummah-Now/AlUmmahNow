import {
	isMediaVideoId, isThumbnailChoicesJob, isVideoRemoved, scrubMediaText, THUMBNAIL_CHOICE_COUNT, THUMBNAIL_CHOICE_FILE,
	thumbnailChoicesBackfillRev, type ThumbnailChoicesJob, type ThumbnailChoicesReport, type ThumbnailChoicesStatus,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import type { MediaEnv, MediaVideo } from './r2-delivery';

type Env = Pick<MediaEnv, 'videos' | 'TRANSCODE_QUEUE' | 'PROCESSING_CHECK_QUEUE' | 'SEARCH_DB'>;
type Status = ThumbnailChoicesStatus['status'];
const STALE_MS = 60 * 60 * 1000;
const PAGE_SIZE = 16;
const SCAN_KIND = 'thumbnail-choices-scan';

function jobFor(video: MediaVideo, jobId: string): ThumbnailChoicesJob | null {
	const r2 = video.r2;
	if (isVideoRemoved(video) || r2?.status !== 'ready' || r2.result?.thumbnailChoices?.length) return null;
	const job = {
		kind: 'thumbnail-choices', videoId: video.id, jobId, rev: r2.rev, access: r2.access,
		rung: r2.result?.rungs?.[0]?.name, durationSeconds: r2.result?.durationSeconds,
	};
	return isThumbnailChoicesJob(job) ? job : null;
}

function statusOf(video: MediaVideo | null, now = Date.now()): ThumbnailChoicesStatus {
	if (!video || isVideoRemoved(video) || video.r2?.status !== 'ready') return { status: 'ineligible' };
	if (video.r2.result?.thumbnailChoices?.length) return { status: 'ready' };
	if (!jobFor(video, '0'.repeat(32))) return { status: 'ineligible' };
	const job = video.r2.thumbnailChoicesJob;
	if (!job) return { status: 'missing' };
	if (job.status === 'failed') return { status: 'failed', error: job.error };
	if (now - Date.parse(job.at) > STALE_MS) return { status: 'failed' };
	return { status: 'queued' };
}

export async function readThumbnailChoicesStatus(env: Env, id: string) {
	return statusOf(await new R2Repository<MediaVideo>(env.videos).getObject(id));
}

export async function queueThumbnailChoices(env: Env, id: string, delaySeconds?: number): Promise<Status> {
	if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE is not bound');
	const jobId = crypto.randomUUID().replaceAll('-', '');
	const repo = new R2Repository<MediaVideo>(env.videos);
	let job: ThumbnailChoicesJob | null = null;
	const saved = await repo.updateObject(id, (video) => {
		job = null;
		const { status } = statusOf(video);
		if (status !== 'missing' && status !== 'failed') return false;
		job = jobFor(video, jobId);
		if (!job || !video.r2) return false;
		video.r2.thumbnailChoicesJob = { jobId, status: 'queued', at: new Date().toISOString() };
		return true;
	});
	if (!job) return statusOf(saved).status;
	try {
		await env.TRANSCODE_QUEUE.send(job, delaySeconds ? { delaySeconds } : undefined);
	} catch (error) {
		await applyThumbnailChoicesReport(env, { job, error: 'Could not queue thumbnail choices' });
		throw error;
	}
	logger.info('[ThumbnailChoices] Queued', { videoId: id, jobId });
	return 'queued';
}

export async function activeThumbnailChoicesJob(env: Env, job: ThumbnailChoicesJob): Promise<ThumbnailChoicesJob | null> {
	const video = await new R2Repository<MediaVideo>(env.videos).getObject(job.videoId);
	if (!video || video.r2?.rev !== job.rev || video.r2?.thumbnailChoicesJob?.jobId !== job.jobId ||
		video.r2.thumbnailChoicesJob.status !== 'queued') return null;
	// Visibility may have moved the rendition while the job was waiting.
	return jobFor(video, job.jobId);
}

export async function applyThumbnailChoicesReport(env: Env, report: ThumbnailChoicesReport): Promise<boolean> {
	const { job } = report;
	const files = [...new Set(report.files?.filter((file) => THUMBNAIL_CHOICE_FILE.test(file)))].sort();
	if (!report.error && files.length !== THUMBNAIL_CHOICE_COUNT) throw new Error('Incomplete thumbnail choices');
	let applied = false;
	await new R2Repository<MediaVideo>(env.videos).updateObject(job.videoId, (video) => {
		applied = false;
		const r2 = video.r2;
		if (isVideoRemoved(video) || r2?.rev !== job.rev || r2.status !== 'ready' || !r2.result || r2.result.thumbnailChoices?.length ||
			r2.thumbnailChoicesJob?.jobId !== job.jobId || r2.thumbnailChoicesJob.status !== 'queued') return false;
		if (report.error) {
			r2.thumbnailChoicesJob = { jobId: job.jobId, status: 'failed', at: new Date().toISOString(), error: scrubMediaText(report.error).slice(0, 300) };
		} else {
			r2.result.thumbnailChoices = files;
			r2.result.thumbnailChoicesRev = thumbnailChoicesBackfillRev(job.jobId);
			delete r2.thumbnailChoicesJob;
		}
		applied = true;
		return true;
	});
	return applied;
}

interface ScanMessage { kind: typeof SCAN_KIND; cursor: string }

export function isThumbnailChoicesScan(value: unknown): value is ScanMessage {
	const candidate = value as Partial<ScanMessage> | null;
	return candidate?.kind === SCAN_KIND && typeof candidate.cursor === 'string' &&
		(candidate.cursor === '' || isMediaVideoId(candidate.cursor));
}

export async function startThumbnailChoicesScan(env: Env): Promise<void> {
	if (!env.PROCESSING_CHECK_QUEUE || !env.SEARCH_DB || !env.TRANSCODE_QUEUE) throw new Error('Thumbnail choices backfill is unavailable');
	await env.PROCESSING_CHECK_QUEUE.send({ kind: SCAN_KIND, cursor: '' } satisfies ScanMessage);
}

export async function handleThumbnailChoicesScan(env: Env, msg: Message<unknown>): Promise<void> {
	if (!isThumbnailChoicesScan(msg.body)) return;
	try {
		if (!env.SEARCH_DB || !env.PROCESSING_CHECK_QUEUE) throw new Error('Thumbnail choices backfill is unavailable');
		const { results } = await env.SEARCH_DB.prepare("SELECT video_id FROM media_jobs WHERE video_id > ? AND status = 'ready' ORDER BY video_id LIMIT ?")
			.bind(msg.body.cursor, PAGE_SIZE).all<{ video_id: string }>();
		for (const [i, { video_id: id }] of results.entries()) await queueThumbnailChoices(env, id, 4 * i);
		const last = results.at(-1)?.video_id;
		if (results.length === PAGE_SIZE && last) {
			await env.PROCESSING_CHECK_QUEUE.send({ kind: SCAN_KIND, cursor: last } satisfies ScanMessage, { delaySeconds: PAGE_SIZE * 4 });
		}
		msg.ack();
	} catch (error) {
		logger.warn('[ThumbnailChoices] Bulk page failed', { cursor: msg.body.cursor, attempts: msg.attempts, error });
		msg.retry({ delaySeconds: 60 });
	}
}
