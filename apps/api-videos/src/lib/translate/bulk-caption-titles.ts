import {
	type CaptionTitleReviewPair, type AdminJob, type BulkCaptionTitleChoice, type BulkCaptionTitleItem,
	type BulkCaptionTitleJob, type BulkCaptionTitlePreview, hasOnlyPlaceholderTitles,
	placeholderTitleSnapshot,
} from '@al-ummah/shared-types';
import type { z } from 'zod';
import { type Video } from '../types';
import R2Repository from '../r2Repo';
import { canOnVideo, loadChannelRecord, memoChannels, ownerOfRecord, type AccessVideo } from '../channelAccess';
import { type JobEnv, type JobOutcome } from '../admin/jobs';
import Queue, { MessageType } from '../queue';
import { buildScanMessages, videoScanAbout, videoScanText } from '../moderation-scan';
import { queueEditCheck } from '../review/scan';
import { logger } from '../logger';
import { readCaptionTitleReviewPair } from './title-suggestion';
import { sha256Hex } from './inline';

export const CAPTION_TITLE_JOB = 'video.replace-caption-titles' as const;
const STEP = 12;

type TitleFields = { title: string; titleLocalized?: Record<string, string> };
type Replacement = {
	jobId: string;
	actorId: string;
	at: string;
	before: TitleFields;
	after: TitleFields;
	undoneAt?: string;
};
export type CaptionTitleReviewState = { captionTitleDismissed?: true; captionTitleReplacement?: Replacement };
type RecordVideo = z.infer<typeof Video> & CaptionTitleReviewState;

export interface BulkCaptionTitleEnv extends JobEnv {
	videos: R2Bucket;
	subtitles?: R2Bucket;
	channels: R2Bucket;
	queue?: QueueBinding;
	MODERATION_QUEUE?: QueueBinding;
}
interface QueueBinding { send(message: unknown): Promise<unknown> }

export interface BulkCaptionTitleParams {
	items: BulkCaptionTitleChoice[];
	replacementId?: string;
	prior?: BulkCaptionTitleItem[];
}

export const hasClosedCaptionTitleReview = (video: CaptionTitleReviewState) =>
	video.captionTitleDismissed === true || !!video.captionTitleReplacement;

async function suggestionFor(env: BulkCaptionTitleEnv, video: RecordVideo): Promise<CaptionTitleReviewPair | null> {
	if (!env.subtitles || hasClosedCaptionTitleReview(video)) return null;
	return readCaptionTitleReviewPair(env.subtitles, video.id, () =>
		hasOnlyPlaceholderTitles(video.title, video.titleLocalized) ? ownerOfRecord(env as never, video) : Promise.resolve(null));
}

const digestOf = (video: TitleFields, pair: CaptionTitleReviewPair) =>
	sha256Hex(JSON.stringify([placeholderTitleSnapshot(video), pair.en ?? null, pair.ar ?? null]));

const titleLanguage = (title: string) => /\p{Script=Arabic}/u.test(title) ? 'ar' : 'en';

function currentTitles(video: TitleFields): CaptionTitleReviewPair {
	const { en, ar } = video.titleLocalized ?? {};
	const titles: CaptionTitleReviewPair = { ...(en ? { en } : {}), ...(ar ? { ar } : {}) };
	const language = titleLanguage(video.title);
	if (!titles[language] && video.title && !Object.values(video.titleLocalized ?? {}).includes(video.title)) {
		titles[language] = video.title;
	}
	return titles;
}

const allowed = (env: BulkCaptionTitleEnv, channelId: string, actorId: string) => {
	const access = memoChannels(env as never);
	return async (video: AccessVideo & { isDeleted?: boolean | null }) => {
		if (video.isDeleted || video.channelId !== channelId) return false;
		const channel = await loadChannelRecord(access, channelId);
		return !!channel && !channel.isDeleted && canOnVideo(access, video, actorId, 'video.edit');
	};
};

export async function previewCaptionTitles(env: BulkCaptionTitleEnv, channelId: string, actorId: string, ids: string[]): Promise<BulkCaptionTitlePreview[]> {
	const repo = new R2Repository<RecordVideo>(env.videos);
	const mayEdit = allowed(env, channelId, actorId);
	const rows: BulkCaptionTitlePreview[] = [];
	for (let start = 0; start < ids.length; start += STEP) {
		rows.push(...await Promise.all(ids.slice(start, start + STEP).map(async (videoId): Promise<BulkCaptionTitlePreview> => {
			try {
				const video = await repo.getObject(videoId);
				if (!video || !(await mayEdit(video))) return { videoId, status: 'unavailable' };
				const suggestion = await suggestionFor(env, video);
				if (!suggestion) return { videoId, status: 'no_suggestion' };
				return {
					videoId, status: 'ready', suggestion, review: await digestOf(video, suggestion),
					current: currentTitles(video),
					handSet: !hasOnlyPlaceholderTitles(video.title, video.titleLocalized),
				};
			} catch (error) {
				logger.warn('[BulkCaptionTitles] Preview failed', { videoId, error });
				return { videoId, status: 'failed' };
			}
		})));
	}
	return rows;
}

export function captionTitleJobView(job: AdminJob): BulkCaptionTitleJob {
	const params = job.params as unknown as BulkCaptionTitleParams;
	const prior = params.prior ?? [];
	return {
		id: job.id, replacementId: params.replacementId ?? job.id, status: job.status,
		total: params.items.length + prior.length,
		items: [...prior, ...((job.result?.items as BulkCaptionTitleItem[] | undefined) ?? [])],
	};
}

function setTitles(video: RecordVideo, titles: TitleFields) {
	video.title = titles.title;
	if (titles.titleLocalized === undefined) delete video.titleLocalized;
	else video.titleLocalized = titles.titleLocalized;
	video.dateModified = new Date().toISOString();
}

async function afterTitleWrite(env: BulkCaptionTitleEnv, video: RecordVideo, actorId: string) {
	await new Queue(env.queue).send(MessageType.VideoEdit, { videoId: video.id, userId: video.userId, channelId: video.channelId });
	if (!env.MODERATION_QUEUE) return;
	await queueEditCheck(env as never, video.id);
	try {
		for (const message of buildScanMessages({ surface: 'video_metadata', event: 'edit', subjectId: video.id, authorId: actorId, channelId: video.channelId, text: videoScanText(video), about: videoScanAbout(video) })) {
			await env.MODERATION_QUEUE.send(message);
		}
	} catch (error) {
		logger.warn('[BulkCaptionTitles] Moderation enqueue failed', { videoId: video.id, error });
	}
}

export async function runBulkCaptionTitles(env: BulkCaptionTitleEnv, job: AdminJob): Promise<JobOutcome> {
	const params = job.params as unknown as BulkCaptionTitleParams;
	const replacementId = params.replacementId ?? job.id;
	const choices = params.items;
	const progress = (job.result?.items as BulkCaptionTitleItem[] | undefined) ?? [];
	const repo = new R2Repository<RecordVideo>(env.videos);
	const mayEdit = allowed(env, job.targetId, job.actorId);
	const next = await Promise.all(choices.slice(progress.length, progress.length + STEP).map(async (choice): Promise<BulkCaptionTitleItem> => {
		const { videoId } = choice;
		try {
			const video = await repo.getObject(videoId);
			if (!video || !(await mayEdit(video))) return { videoId, status: 'unavailable' };
			if (video.captionTitleReplacement?.jobId === replacementId) return { videoId, status: 'replaced' };
			const suggestion = await suggestionFor(env, video);
			if (!suggestion) return { videoId, status: 'no_suggestion' };
			if ((!choice.overwrite && !hasOnlyPlaceholderTitles(video.title, video.titleLocalized)) ||
				choice.review !== await digestOf(video, suggestion)) return { videoId, status: 'changed' };
			const snapshot = placeholderTitleSnapshot(video);
			const { data, rejected } = await repo.updateObjectOrReject<BulkCaptionTitleItem['status']>(videoId, (fresh) => {
				if (fresh.isDeleted || fresh.channelId !== video.channelId || fresh.userId !== video.userId) return { reject: 'unavailable' };
				if (fresh.captionTitleReplacement?.jobId === replacementId) return { reject: 'replaced' };
				if (hasClosedCaptionTitleReview(fresh)) return { reject: 'no_suggestion' };
				if (placeholderTitleSnapshot(fresh) !== snapshot) return { reject: 'changed' };
				const before = { title: fresh.title, titleLocalized: fresh.titleLocalized };
				const titles = currentTitles(fresh);
				const arabicBase = titles.ar === fresh.title;
				const after = {
					title: suggestion.en ?? (arabicBase ? suggestion.ar : undefined) ?? fresh.title,
					titleLocalized: { ...fresh.titleLocalized, ...titles, ...suggestion },
				};
				fresh.captionTitleReplacement = { jobId: replacementId, actorId: job.actorId, at: new Date().toISOString(), before, after };
				setTitles(fresh, after);
				return true;
			});
			if (data && !rejected) await afterTitleWrite(env, data, job.actorId);
			return { videoId, status: rejected ?? (data ? 'replaced' : 'unavailable') };
		} catch (error) {
			logger.warn('[BulkCaptionTitles] Replacement failed', { videoId, jobId: job.id, error });
			return { videoId, status: 'failed' };
		}
	}));
	const items = [...progress, ...next];
	return items.length < choices.length ? { done: false, params: job.params, result: { items } } : { done: true, result: { items } };
}

export async function undoCaptionTitle(env: BulkCaptionTitleEnv, channelId: string, actorId: string, jobId: string, videoId: string) {
	const repo = new R2Repository<RecordVideo>(env.videos);
	const video = await repo.getObject(videoId);
	if (!video || !(await allowed(env, channelId, actorId)(video))) return 'unavailable';
	const { data, rejected } = await repo.updateObjectOrReject<'changed' | 'undone' | 'unavailable'>(videoId, (fresh) => {
		if (fresh.isDeleted || fresh.channelId !== video.channelId || fresh.userId !== video.userId) return { reject: 'unavailable' };
		const record = fresh.captionTitleReplacement;
		if (!record || record.jobId !== jobId || record.actorId !== actorId) return { reject: 'unavailable' };
		if (record.undoneAt) return { reject: 'undone' };
		if (placeholderTitleSnapshot(fresh) !== placeholderTitleSnapshot(record.after)) return { reject: 'changed' };
		setTitles(fresh, record.before);
		record.undoneAt = new Date().toISOString();
		return true;
	});
	if (data && !rejected) await afterTitleWrite(env, data, actorId);
	return rejected ?? (data ? 'undone' : 'unavailable');
}

/** Dismissal and replacement contend on the same video record. */
export async function markCaptionTitleDismissed(env: BulkCaptionTitleEnv, videoId: string, video: TitleFields) {
	const repo = new R2Repository<RecordVideo>(env.videos);
	const snapshot = placeholderTitleSnapshot(video);
	const { data, rejected } = await repo.updateObjectOrReject<true>(videoId, (fresh) => {
		if (fresh.isDeleted || fresh.captionTitleReplacement || placeholderTitleSnapshot(fresh) !== snapshot) return { reject: true };
		if (fresh.captionTitleDismissed) return false;
		fresh.captionTitleDismissed = true;
		return true;
	});
	return !!data && !rejected;
}
