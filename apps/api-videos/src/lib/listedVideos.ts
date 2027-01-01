/**
 * Public videos kept between requests for the lists that need more of a video than a card has: GET /api/videos and
 * GET /api/shorts (its play addresses are made from the record). Both read one R2 object per video shown, which was
 * most of their time (production 2027-01-01: 15 to 29 reads, 2.5 s). Order and pages always come from the index.
 *
 * A kept video is used only while its visibility mark and its version in the index are the ones it was kept with
 * (lib/videoCards.ts): private, unlisted, deleted, hidden, held, scheduled and processing videos drop out with the write
 * that makes them so, and an edit (an age limit, a title, a new rendition) is a new version. Everything else is read.
 *
 * Kept is what the lists show everyone. Comments, the file's name and why an upload failed are left out: the people of
 * the video's own channel get those from the record (videoList.ts). Views count up without a new version, so the
 * index's own count is taken when it is higher.
 */
import { publicCommentsCount } from './comments';
import { readVisibilityEpochs } from './ranking/homeCache';
import { keptVideoReader } from './videoCards';
import { isVideoPubliclyVisible, type VisibilityFields } from './visibility';

/** Bounds how old a kept video can be when a write never reached the index. */
const LISTED_VIDEO_TTL_SECONDS = 60 * 60;

/** What the index row of a listed video says beside its id. */
export interface ListedRow {
	/** The record's version the index was written from; 0 when it does not say */
	version: number;
	views: number;
	channelId: string | null;
}

interface Kept {
	record: Record<string, unknown>;
	comments: number;
}

/** Never kept: other people's words, what only the channel's people see, upload bookkeeping. */
const LEFT_OUT = ['comments', 'dislikes', 'originalFilename', 'processingIssue', 'processingCheck', 'uploadFingerprint', 'sourceSha256', 'sourceFile', 'tusUpload'] as const;

function keep(video: Record<string, unknown>): Kept | null {
	if (!isVideoPubliclyVisible(video as VisibilityFields)) return null;
	const record = { ...video };
	for (const field of LEFT_OUT) delete record[field];
	if (Array.isArray(video.dislikes)) record.dislikes = [];
	// Its kind is public, its reason is not
	const issue = video.processingIssue as { kind?: unknown } | null | undefined;
	if (issue) record.processingIssue = { kind: issue.kind };
	return { record, comments: publicCommentsCount(video.comments as never) };
}

export interface ListedVideo<T> {
	video: T;
	commentsCount: number;
	/** From what was kept: without the fields of LEFT_OUT */
	kept: boolean;
}

/** `row` is what the index says of it in this request; without one the record is read. Throws when that fails. */
export type ListedVideoReader<T> = (id: string, row?: ListedRow) => Promise<ListedVideo<T> | null>;

export function listedVideoReader<T extends object>(options: {
	env: { videos: R2Bucket; global_settings?: R2Bucket };
	requestUrl: string;
	waitUntil: ((promise: Promise<unknown>) => void) | null;
}): ListedVideoReader<T> {
	const settings = options.env.global_settings;
	const read = keptVideoReader<Record<string, unknown>, 'kept', Kept>({
		bucket: options.env.videos,
		requestUrl: options.requestUrl,
		waitUntil: options.waitUntil,
		epochs: settings ? readVisibilityEpochs(settings) : Promise.resolve(() => null),
		name: 'listed-video/v1',
		field: 'kept',
		ttlSeconds: LISTED_VIDEO_TTL_SECONDS,
		build: keep,
	});
	return async (id, row) => {
		const found = await read({ id, indexVersion: row?.version });
		const record = 'kept' in found ? found.kept.record : found.record;
		if (!record) return null;
		const views = Number(record.views) || 0;
		return {
			video: (row && 'kept' in found && row.views > views ? { ...record, views: row.views } : record) as T,
			commentsCount: 'kept' in found ? found.kept.comments : publicCommentsCount(record.comments as never),
			kept: 'kept' in found,
		};
	};
}
