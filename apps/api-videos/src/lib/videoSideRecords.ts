/**
 * What a video leaves outside its own record, removed when the video is deleted for good.
 *
 * - subtitles `<videoId>/…`: the tracks and their metadata (`uploadedBy` names the uploader), and the
 *   text of every caption version; SEARCH_DB `caption_versions`: their rows (who made each).
 * - global_settings `ops/upload-reaper/created/<id>` (lib/uploads/reaper.ts): the upload
 *   marker `{ userId, channelId, at }`. The upload flows key it by the Bunny GUID, which is no
 *   longer the video id on new records (lib/media/ingest.ts), so both keys are deleted.
 * - global_settings `ops/upload-reaper/items/<id>.json`: the reaper's result, with the title, channel and owner, and its
 *   row in SEARCH_DB `upload_reaper_items` (lib/uploads/stale-list.ts).
 * - scheduled-videos `<yyyy-mm-dd>/<hh>/<videoId>.json` (lib/videoSchedule.ts): the scheduler's
 *   entry `{ title, userId, … }` of a video still scheduled when it was deleted.
 * - global_settings `ops/playlist-adds/<videoId>/…` (lib/playlistUploadAdds.ts): the upload's
 *   playlist adds `{ requestedBy, … }`.
 * - global_settings `ops/upload-fingerprints/<key>.json` (lib/uploads/initiateOnce.ts): the file
 *   claim `{ userId, channelId, videoId }`, found through the record's `uploadFingerprint`, released
 *   only while it still points at this video.
 *
 * - SEARCH_DB: its machine translations, suggestions and collaborations (lib/collaborationsLifecycle.ts), and what was asked
 *   and decided about its blur (lib/media/blur-corrections.ts).
 *
 * Every delete path calls this: the purge job (lib/admin/service.ts purgeVideo, which the creator's
 * "Delete permanently" and the 30-day cleanup run), the GDPR erase (lib/privacy/user-data.ts) and
 * the run-account erase (lib/privacy/run-user-erase.ts). Idempotent; missing buckets are skipped.
 */
import type { SearchDb } from '@al-ummah/shared-types';
import { itemKey, UPLOAD_MARKER_PREFIX } from './uploads/reaper';
import { deleteStaleItemRows, reaperIdsOf } from './uploads/stale-list';
import { releaseClaimFor } from './uploads/initiateOnce';
import { PLAYLIST_ADD_PREFIX } from './playlistUploadAdds';
import { deleteVersionRows } from './captions/versions';
import { purgeItemCollaborationsStatements } from './collaborationsLifecycle';
import { eraseCase } from './media/picture-blur';

interface ListableBucket {
	list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
	delete(keys: string | string[]): Promise<void>;
}
async function deletePrefix(bucket: ListableBucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, limit: 1000 });
		keys.push(...page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	if (keys.length) await bucket.delete(keys);
	return keys;
}

interface DeletableBucket {
	delete(keys: string | string[]): Promise<void>;
}

export interface VideoSideRecordsEnv {
	subtitles?: unknown;
	global_settings?: unknown;
	SCHEDULED_VIDEOS?: unknown;
	'scheduled-videos'?: unknown;
	SEARCH_DB?: unknown;
}

/** The scheduler's key for a video scheduled at `date` (UTC day and hour). */
export function scheduleKey(date: Date, videoId: string): string {
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}/${pad(date.getUTCHours())}/${videoId}.json`;
}

/**
 * Deletes the video's subtitles, upload marker and scheduler entry. Returns the keys deleted.
 * `folders: false`: not what is found by listing (subtitles, playlist adds); the caller deletes those a page at a time.
 */
export async function deleteVideoSideRecords(
	env: VideoSideRecordsEnv,
	videoId: string,
	record?: { scheduledPublishDate?: unknown; uploadFingerprint?: unknown; media?: unknown } | null,
	opts: { folders?: boolean } = {},
): Promise<string[]> {
	if (!videoId) return [];
	const deleted: string[] = [];
	const subtitles = env.subtitles as ListableBucket | undefined;
	if (subtitles && opts.folders !== false) deleted.push(...(await deletePrefix(subtitles, `${videoId}/`)).map((k) => `subtitles/${k}`));
	const settings = env.global_settings as (ListableBucket & { get(key: string): Promise<{ etag: string; json<T>(): Promise<T> } | null> }) | undefined;
	if (settings) {
		const markers = reaperIdsOf(videoId, record).flatMap((id) => [`${UPLOAD_MARKER_PREFIX}${id}`, itemKey(id)]);
		await settings.delete(markers);
		deleted.push(...markers.map((key) => `global_settings/${key}`));
		if (opts.folders !== false) deleted.push(...(await deletePrefix(settings, `${PLAYLIST_ADD_PREFIX}${videoId}/`)).map((k) => `global_settings/${k}`));
		if (typeof record?.uploadFingerprint === 'string' && record.uploadFingerprint) {
			if (await releaseClaimFor(settings as never, record.uploadFingerprint, videoId)) deleted.push(`global_settings/upload-fingerprint/${record.uploadFingerprint}`);
		}
	}
	// Viewer-side machine translations of the title and description (AUN-CAPTIONS §5.9)
	const search = env.SEARCH_DB as { prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> } } } | undefined;
	if (search?.prepare) {
		await search.prepare('DELETE FROM metadata_translations WHERE video_id = ?').bind(videoId).run();
		deleted.push(`search_db/metadata_translations/${videoId}`);
		// Suggestions made from its text (docs/features/25-tag-suggestions.md)
		for (const table of ['video_suggestions', 'video_suggestion_jobs', 'upload_progress', 'video_blur']) {
			await search.prepare(`DELETE FROM ${table} WHERE video_id = ?`).bind(videoId).run();
			deleted.push(`search_db/${table}/${videoId}`);
		}
		await deleteStaleItemRows(search as never, videoId, record);
		deleted.push(`search_db/upload_reaper_items/${videoId}`);
		const db = env.SEARCH_DB as SearchDb;
		await db.batch(purgeItemCollaborationsStatements(db, 'video', videoId));
		deleted.push(`search_db/collaborations/${videoId}`);
		await eraseCase(env as never, 'video', videoId);
		deleted.push(`search_db/blur_cases/${videoId}`);
		// Every caption version; their texts are in the subtitles folder
		await deleteVersionRows(search as never, videoId);
		deleted.push(`search_db/caption_versions/${videoId}`);
	}
	const scheduled = (env.SCHEDULED_VIDEOS ?? env['scheduled-videos']) as DeletableBucket | undefined;
	const when = typeof record?.scheduledPublishDate === 'string' ? new Date(record.scheduledPublishDate) : null;
	if (scheduled && when && !Number.isNaN(when.getTime())) {
		const key = scheduleKey(when, videoId);
		await scheduled.delete(key);
		deleted.push(`scheduled-videos/${key}`);
	}
	return deleted;
}
