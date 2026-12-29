/** The admin's list of uploads that go on now or ended in the last 14 days (docs/media-delivery/SLOW-UPLOADS.md). */
import { isUploadIssueCode, type AdminUploadRow, type AdminUploadsPage, type AdminUploadStopReason } from '@al-ummah/shared-types';
import { getJob, type JobEnv } from '../admin/jobs';
import { readMany } from '../admin/directory';
import { waitsForBunny } from '../media/source-changed';
import { bunnySendJobId } from './bunny-lost';
import { finishDay } from './finish-by';
import { isStoppedUpload, type UploadVideo } from './lifecycle';
import { progressPage, type UploadProgressRow } from './progress';
import { readItem, readReaperConfig, type ReaperEnv } from './reaper';

/** Without a byte for this long it waits for its device; a phone on a bad line breaks and goes on within it. */
export const MOVING_MS = 2 * 60_000;

type ListEnv = JobEnv & Pick<ReaperEnv, 'global_settings' | 'SEARCH_DB'> & { videos: R2Bucket; channels: R2Bucket };
type Texts = Record<string, string> | null;
type ListVideo = UploadVideo & { titleLocalized?: Texts; isDeleted?: boolean };
type ListChannel = { name?: string; nameLocalized?: Texts };

const ARRIVED = new Set(['processing', 'ready', 'uploaded']);

/** Why it will not go on by itself; null when it goes on, waits or is complete. */
function stopReason(row: UploadProgressRow, video: ListVideo | undefined): AdminUploadStopReason | null {
	if (!video || video.isDeleted || isStoppedUpload(video)) return 'deleted';
	const issue = video.processingIssue as { kind?: string; code?: string; canContinue?: boolean } | null | undefined;
	if (isUploadIssueCode(issue?.code)) return issue.code;
	if (row.ended_at || ARRIVED.has(video.uploadStatus)) return null;
	if (video.uploadStatus === 'failed') return issue?.kind === 'encode_failed' ? 'encode_failed' : issue?.canContinue ? 'upload_stopped' : 'needs_reupload';
	return row.stopped === 'refused' ? 'account' : null;
}

/** Newest first. `hide`: videos this reader may not see. Throws when a store fails: half a list would look whole. */
export async function listUploads(env: ListEnv, query: { limit: number; cursor?: string; hide?: readonly string[] }, now = Date.now()): Promise<AdminUploadsPage> {
	const { rows, nextCursor } = await progressPage(env, query);
	const [config, videos] = await Promise.all([readReaperConfig(env), readMany<ListVideo>(env.videos, rows.map((r) => r.video_id))]);
	const channelOf = (video: ListVideo | undefined) => (video?.channelId && video.channelId !== video.userId ? video.channelId : null);
	const channels = await readMany<ListChannel>(env.channels, [...videos.values()].flatMap((v) => channelOf(v) ?? []));
	const items = await Promise.all(rows.map(async (row): Promise<AdminUploadRow> => {
		const video = videos.get(row.video_id);
		const channelId = channelOf(video);
		const channel = channelId ? channels.get(channelId) : undefined;
		const reason = stopReason(row, video);
		const arrived = !!row.ended_at || ARRIVED.has(video?.uploadStatus ?? '');
		const moving = now - (Date.parse(row.last_byte_at ?? '') || Date.parse(row.started_at)) < MOVING_MS;
		const wait = video ? waitsForBunny(video) : null;
		const [item, job] = await Promise.all([
			config.mode === 'live' && video && !arrived ? readItem(env, row.video_id) : null,
			wait ? getJob(env, bunnySendJobId(wait.uploadKey)) : null,
		]);
		return {
			videoId: row.video_id,
			uploadId: row.upload_key,
			title: video?.title ?? null,
			titleLocalized: video?.titleLocalized ?? null,
			channelId,
			channelName: channel?.name ?? null,
			channelNameLocalized: channel?.nameLocalized ?? null,
			state: reason ? 'stopped' : arrived ? 'uploaded' : moving ? 'uploading' : 'waiting',
			reason,
			said: reason === 'needs_reupload' || reason === 'upload_stopped' ? (video?.processingIssue?.reason ?? null) : null,
			stored: row.stored,
			fileSize: row.file_size,
			speed: row.speed,
			averageSpeed: row.timed_bytes > 0 && row.timed_ms > 0 ? Math.round((row.timed_bytes * 1000) / row.timed_ms) : null,
			breaks: row.breaks,
			lastBreakAt: row.last_break_at,
			storageFailed: row.stopped === 'storage',
			startedAt: row.started_at,
			lastByteAt: row.last_byte_at,
			app: row.app,
			appVersion: row.app_version,
			finishBy: (video && finishDay(video, { config, progress: row, item }, now).finishBy) ?? null,
			bunnySend: wait && {
				sent: typeof job?.params.sent === 'number' ? job.params.sent : 0,
				fileSize: wait.fileSize,
				job: job && { id: job.id, kind: job.kind, status: job.status, attempts: job.attempts, maxAttempts: job.maxAttempts, nextRunAt: job.nextRunAt, lastError: job.lastError },
			},
		};
	}));
	return { items, nextCursor };
}
