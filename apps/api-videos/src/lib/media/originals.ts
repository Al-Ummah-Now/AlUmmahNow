/**
 * Our own copy of each upload, so the R2 transcode never waits for Bunny
 * (docs/media-delivery/ORIGINALS.md). Bucket: al-ummah-now-media-originals[-env] (MEDIA_ORIGINALS).
 *
 *   TUS PATCH ─► teePatch: stream to Bunny and to src/<id>/<upload>/<offset>.
 *   POST /upload (multipart) ─► putWholeOriginal
 *   markUploadComplete ─► completeOriginal: parts cover [0, size)? manifest + media_originals row
 *   daily cron ─► sweepOriginals (retention), purge ─► deleteOriginal
 *
 * Never fails an upload: every R2 problem is logged and the transcode falls back to Bunny's MP4.
 */
import { originalManifestKey, originalPartKey, originalPrefix, partsCover, partsFromKeys, type OriginalManifest } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { isTooLongRefused, usableBunnyRef } from './source-changed';
import { effectiveOriginalsRetention } from './originals-retention';

export interface OriginalsEnv {
	MEDIA_ORIGINALS?: R2Bucket;
	SEARCH_DB?: D1Database;
	/** The retention days (admin setting, originals-retention.ts) */
	global_settings?: R2Bucket;
	/** Video records: retention keeps the original of a video R2 alone holds */
	videos?: R2Bucket;
}

/** Copy only known-length PATCHes within the supported per-request copy size. */
export const MAX_TEE_BYTES = 64 * 1024 * 1024;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Split a TUS PATCH body with backpressure from both destinations. Stream.tee can queue the
 * whole body behind a slow reader. R2 failure detaches that copy and lets Bunny keep reading.
 * If Bunny refuses the request, stop the copy before waiting for it.
 */
export function teePatch(
	env: OriginalsEnv,
	body: ReadableStream<Uint8Array>,
	p: { videoId: string; uploadId: string; offset: number; length: number | null },
): { body: ReadableStream<Uint8Array>; stored: Promise<boolean>; stop?: (error?: unknown) => void } {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket || p.length === null || !(p.length > 0) || p.length > MAX_TEE_BYTES || !Number.isFinite(p.offset)) {
		if (bucket && p.length !== 0) logger.warn('[Originals] PATCH not copied', { videoId: p.videoId, offset: p.offset, length: p.length });
		return { body, stored: Promise.resolve(false) };
	}
	const reader = body.getReader();
	const fixed = new FixedLengthStream(p.length);
	const writer = fixed.writable.getWriter();
	const stopCopy = (error: unknown) => {
		if (!fixed.readable.locked) void fixed.readable.cancel(error).catch(() => undefined);
		void writer.abort(error).catch(() => undefined);
	};
	const stop = (error: unknown = new Error('Upload service did not accept PATCH')) => {
		void reader.cancel(error).catch(() => undefined);
		stopCopy(error);
	};
	const stored = bucket
		.put(originalPartKey(p.videoId, p.uploadId, p.offset), fixed.readable, { httpMetadata: { contentType: 'application/octet-stream' } })
		.then(() => true)
		.catch((error) => {
			stopCopy(error);
			logger.warn('[Originals] PATCH copy failed; this upload will use Bunny for R2', { videoId: p.videoId, offset: p.offset, error: msg(error) });
			return false;
		});
	const toBunny = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					await writer.close().catch(() => undefined);
					controller.close();
					return;
				}
				await writer.write(value).catch(() => undefined);
				controller.enqueue(value);
			} catch (error) {
				stop(error);
				throw error;
			}
		},
		cancel: stop,
	}, { highWaterMark: 0 });
	return { body: toBunny, stored, stop };
}

/** The whole file at once (POST /upload). */
export async function putWholeOriginal(env: OriginalsEnv, videoId: string, uploadId: string, data: ArrayBuffer | Blob): Promise<boolean> {
	if (!env.MEDIA_ORIGINALS) return false;
	try {
		await env.MEDIA_ORIGINALS.put(originalPartKey(videoId, uploadId, 0), data, { httpMetadata: { contentType: 'application/octet-stream' } });
		return true;
	} catch (error) {
		logger.warn('[Originals] Whole-file copy failed', { videoId, error: msg(error) });
		return false;
	}
}

async function listAll(bucket: R2Bucket, prefix: string): Promise<{ key: string; size: number; uploaded: Date }[]> {
	const out: { key: string; size: number; uploaded: Date }[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix, cursor, limit: 1000 });
		for (const o of page.objects) out.push({ key: o.key, size: o.size, uploaded: o.uploaded });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out;
}

/**
 * Upload done (Bunny holds every byte): if our parts of the newest upload id cover the file, write
 * the manifest the media worker reads. Returns whether an original is available.
 */
export async function completeOriginal(env: OriginalsEnv, videoId: string, size: number, knownUploadId?: string): Promise<boolean> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket || !(size > 0)) return false;
	try {
		const objects = (await listAll(bucket, originalPrefix(videoId))).filter((o) => !o.key.endsWith('/manifest.json'));
		// The newest upload id (a re-upload starts a new session; its parts are written last)
		const byUpload = new Map<string, number>();
		for (const o of objects) {
			const uploadId = o.key.slice(originalPrefix(videoId).length).split('/')[0]!;
			byUpload.set(uploadId, Math.max(byUpload.get(uploadId) ?? 0, o.uploaded.getTime()));
		}
		// The upload that just finished when the caller knows it; else the newest
		const uploadId = knownUploadId && byUpload.has(knownUploadId) ? knownUploadId : [...byUpload.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
		if (!uploadId) return false;
		const parts = partsFromKeys(objects, videoId, uploadId);
		const cover = partsCover(parts, size);
		if (!cover.complete) {
			logger.warn('[Originals] Incomplete copy; R2 will use Bunny for this video', { videoId, uploadId, size, firstGapAt: cover.firstGapAt });
			return false;
		}
		const manifest: OriginalManifest = { uploadId, size, parts: parts.length, partIndex: parts.map(({ key, size }) => ({ key, size })), completedAt: new Date().toISOString() };
		await bucket.put(originalManifestKey(videoId), JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
		await env.SEARCH_DB?.prepare(
			`INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at, deleted_at) VALUES (?1, ?2, ?3, ?4, ?5, NULL)
			 ON CONFLICT (video_id) DO UPDATE SET upload_id = excluded.upload_id, bytes = excluded.bytes, parts = excluded.parts, completed_at = excluded.completed_at, deleted_at = NULL`,
		)
			.bind(videoId, uploadId, size, parts.length, manifest.completedAt)
			.run()
			.catch((error) => logger.warn('[Originals] Could not record the original', { videoId, error: msg(error) }));
		return true;
	} catch (error) {
		logger.warn('[Originals] Completion check failed', { videoId, error: msg(error) });
		return false;
	}
}

/** Every original object of a video (purge, erase, retention). Idempotent. */
/** The kept original's row: deleted. */
export async function closeOriginal(env: Pick<OriginalsEnv, 'SEARCH_DB'>, videoId: string): Promise<void> {
	await env.SEARCH_DB?.prepare('UPDATE media_originals SET deleted_at = ?2 WHERE video_id = ?1 AND deleted_at IS NULL')
		.bind(videoId, new Date().toISOString())
		.run()
		.catch(() => undefined);
}

export async function deleteOriginal(env: OriginalsEnv, videoId: string): Promise<number> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) return 0;
	const keys = (await listAll(bucket, originalPrefix(videoId))).map((o) => o.key);
	for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
	await closeOriginal(env, videoId);
	return keys.length;
}

/**
 * Is this original the master of the video's only copy? The record decides: no Bunny copy
 * that counts (usableBunnyRef null) means R2 plays it alone. A missing record keeps today's rule (the purge removes
 * originals of removed videos); no videos binding keeps it (nothing can be checked). Throws when the bucket fails
 * (the sweep skips the row this run). A video refused as too long is no copy's master (it expires at the maximum).
 */
async function isSoleCopyMaster(env: OriginalsEnv, videoId: string): Promise<boolean> {
	if (!env.videos) return true;
	const object = await env.videos.get(videoId);
	if (!object) return false;
	const video = await object.json();
	// Refused as longer than the plan allows: nothing plays it, so its original is kept for a retry after a
	// plan upgrade until the maximum, then swept like any other (never kept for good as a sole copy)
	if (isTooLongRefused(video)) return false;
	return !usableBunnyRef(video);
}

/** The cut-offs of one sweep: kept at least the retention days with a ready R2 rendition, or older than the maximum. */
export interface OriginalsSweepWindow {
	keepUntil: string;
	maxUntil: string;
}

/** Where the next page starts: after this row (completed_at, video_id). */
export interface OriginalsSweepCursor {
	at: string;
	id: string;
}

export const ORIGINALS_SWEEP_PAGE = 200;

/** The window from the retention setting; throws when the setting can't be read (never the defaults then). */
export async function originalsSweepWindow(env: OriginalsEnv, now = Date.now()): Promise<OriginalsSweepWindow> {
	const { retentionDays, maxDays } = await effectiveOriginalsRetention(env, now);
	return {
		keepUntil: new Date(now - retentionDays * 86400_000).toISOString(),
		maxUntil: new Date(now - maxDays * 86400_000).toISOString(),
	};
}

/**
 * One page of the sweep, in completed_at order after `after`. Reads idx_media_originals_sweep (a partial index of the rows
 * still kept and not marked): `maxUntil` is before `keepUntil` (the maximum is at least the retention), so every row due
 * was completed before `keepUntil`, and the range bounds the walk. A row the page could not delete stays for the next run.
 */
export async function sweepOriginalsPage(
	env: OriginalsEnv,
	window: OriginalsSweepWindow,
	after: OriginalsSweepCursor | null,
	limit = ORIGINALS_SWEEP_PAGE,
): Promise<{ deleted: number; kept: number; failed: number; next: OriginalsSweepCursor | null }> {
	if (!env.SEARCH_DB || !env.MEDIA_ORIGINALS) return { deleted: 0, kept: 0, failed: 0, next: null };
	if (!env.videos) throw new Error('videos is not bound: the sweep cannot tell which originals are a video’s only copy');
	const { results } = await env.SEARCH_DB.prepare(ORIGINALS_SWEEP_SQL)
		.bind(window.keepUntil, window.maxUntil, after?.at ?? '', after?.id ?? '', limit)
		.all<{ video_id: string; completed_at: string }>();
	const rows = results ?? [];
	let deleted = 0;
	let kept = 0;
	let failed = 0;
	for (const r of rows) {
		try {
			if (await isSoleCopyMaster(env, r.video_id)) {
				await env.SEARCH_DB.prepare("UPDATE media_originals SET keep = 'sole_copy' WHERE video_id = ?1").bind(r.video_id).run();
				kept++;
				continue;
			}
			await deleteOriginal(env, r.video_id);
			deleted++;
		} catch (error) {
			failed++;
			logger.warn('[Originals] Retention delete failed', { videoId: r.video_id, error: msg(error) });
		}
	}
	const last = rows.at(-1);
	return { deleted, kept, failed, next: rows.length === limit && last ? { at: last.completed_at, id: last.video_id } : null };
}

/**
 * The sweep's page query. EXPLAIN QUERY PLAN: SEARCH o USING INDEX idx_media_originals_sweep (completed_at>? AND completed_at<?),
 * media_jobs by its key, no sort. Named, since the planner otherwise takes idx_media_originals_due and sorts the whole range.
 */
export const ORIGINALS_SWEEP_SQL = `SELECT o.video_id, o.completed_at FROM media_originals o INDEXED BY idx_media_originals_sweep LEFT JOIN media_jobs j ON j.video_id = o.video_id
 WHERE o.deleted_at IS NULL AND o.keep IS NULL AND o.completed_at < ?1 AND (j.status = 'ready' OR o.completed_at < ?2)
   AND (o.completed_at > ?3 OR (o.completed_at = ?3 AND o.video_id > ?4))
 ORDER BY o.completed_at, o.video_id LIMIT ?5`;

/**
 * Delete originals kept at least the retention days whose R2 rendition is ready, and any older than the maximum days
 * (admin setting, Video providers → Cloudflare R2 settings; 30 / 90 by default). Never the original of a video Bunny holds
 * no copy of: R2 is its only copy and the original its master (marked `keep`, skipped from then on). The daily cron runs it
 * as the admin job 'media.sweep-originals' (originals-sweep-job.ts), a page per step; this runs it inline (tests, tools).
 * Throws when the retention setting can't be read.
 */
export async function sweepOriginals(env: OriginalsEnv, now = Date.now(), maxPages = 50): Promise<{ deleted: number }> {
	if (!env.SEARCH_DB || !env.MEDIA_ORIGINALS) return { deleted: 0 };
	const window = await originalsSweepWindow(env, now);
	let deleted = 0;
	let after: OriginalsSweepCursor | null = null;
	for (let page = 0; page < maxPages; page++) {
		const step = await sweepOriginalsPage(env, window, after);
		deleted += step.deleted;
		if (!step.next) break;
		after = step.next;
	}
	return { deleted };
}

/** Bytes currently kept (daily cost job). */
export async function originalsStoredBytes(env: OriginalsEnv): Promise<number | undefined> {
	try {
		const row = await env.SEARCH_DB?.prepare('SELECT COALESCE(SUM(bytes), 0) AS b FROM media_originals WHERE deleted_at IS NULL').first<{ b: number }>();
		return row?.b ?? undefined;
	} catch {
		return undefined;
	}
}
