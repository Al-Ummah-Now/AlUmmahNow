/**
 * Every video of a channel with what is known about the file it was made from, so the import app can tell which files
 * of a folder the channel already has, whichever way they were uploaded (wiki TOOLS-ADMIN).
 *
 *   channelVideos       one page, by id: size, file name, duration and the hashes that are known
 *   askForEdgeHashes    the hash of the first and last MiB of originals we keep, for videos that have none: made by the queued
 *                       admin job 'import.edge-hashes' (a few videos a step, two or three small ranged reads each), once
 *
 * The file name comes from the upload (kept since it is, never shown to viewers), a bulk upload or a matched YouTube export.
 * A hash is used only while the original is the file the video has: its size must be the video's.
 *
 * The size is the uploaded file's, or it is not given: until 2026-12-31 a video's `fileSize` became what Bunny stores of it
 * (every encoded version) once it was ready, so on a finished video it says nothing. `uploadedBytes` is written when the file
 * has arrived whole; an older video has its size from its upload's fingerprint or the row of its original, which stays when the
 * original itself is deleted.
 */
import {
	baseName,
	originalManifestKey,
	originalPrefix,
	partsFromKeys,
	planOriginalRange,
	withStorageRetry,
	type AdminImportChannelVideo,
	type AdminImportEdgeHashes,
	type AdminJob,
	type OriginalManifest,
	type OriginalPart,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { createJob, type JobEnv, type JobOutcome } from './jobs';

export const EDGE_HASHES_JOB = 'import.edge-hashes' as const;
/** Videos one request may ask about, and one page of the list. */
export const CHANNEL_VIDEOS_MAX = 100;
/** Videos one step of the job reads. */
export const EDGE_HASHES_STEP = 10;
/** The first and the last this many bytes, or all of a file of at most twice as many (as the apps and the web make it). */
export const EDGE_BYTES = 1024 * 1024;

export interface ChannelVideosEnv extends JobEnv {
	SEARCH_DB: NonNullable<JobEnv['SEARCH_DB']>;
	videos: unknown;
	MEDIA_ORIGINALS?: R2Bucket;
}

/** What an upload said about its file; the size tells whether it still is the video's. */
export interface SourceFile {
	name: string;
	size: number;
	edgeHash?: string;
}

interface FileRecord {
	id?: string;
	channelId?: string;
	isDeleted?: boolean;
	abandoned?: unknown;
	title?: string;
	fileSize?: number;
	uploadedBytes?: number;
	duration?: number;
	originalFilename?: string;
	sourceFile?: SourceFile;
	sourceSha256?: string;
	uploadRound?: number;
	uploadStatus?: string;
	processingIssue?: { kind?: string };
}

const HASH = /^[0-9a-f]{64}$/;
const hashOr = (value: unknown): string | undefined => (typeof value === 'string' && HASH.test(value) ? value : undefined);
const sizeOr = (value: unknown): number | undefined => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : undefined);

/**
 * A client's fingerprint as what is kept of its file. The server's own uploads (a link, a social source) make up a name and a
 * hash to find their upload again, with no date: those say nothing about the file.
 */
export function sourceFileOf(fingerprint: { name: string; size: number; lastModified: number; hash: string } | undefined, name?: string): { sourceFile?: SourceFile } {
	if (!fingerprint || !(fingerprint.lastModified > 0)) return {};
	return { sourceFile: { name: baseName(name || fingerprint.name).slice(0, 500), size: fingerprint.size, edgeHash: fingerprint.hash } };
}

function stateOf(video: FileRecord): AdminImportChannelVideo['video'] {
	if (video.uploadStatus === 'failed' && video.processingIssue?.kind === 'needs_reupload') return 'needs_file';
	return video.abandoned || video.uploadStatus === 'initiated' || video.uploadStatus === 'uploading' ? 'unfinished' : 'there';
}

interface OriginalRow { video_id: string; upload_id: string; bytes: number; deleted_at: string | null; keep: string | null; edge_hash: string | null }

async function byVideo<T extends { video_id: string }>(env: ChannelVideosEnv, sql: string, ids: string[]): Promise<Map<string, T>> {
	const { results } = await env.SEARCH_DB.prepare(sql).bind(JSON.stringify(ids)).all<T>();
	return new Map((results ?? []).map((row) => [row.video_id, row]));
}

const originalsOf = (env: ChannelVideosEnv, ids: string[]) =>
	byVideo<OriginalRow>(env, 'SELECT video_id, upload_id, bytes, deleted_at, keep, edge_hash FROM media_originals WHERE video_id IN (SELECT value FROM json_each(?))', ids);

const readVideo = (env: ChannelVideosEnv, id: string) => new R2Repository<FileRecord>(env.videos as never).getObject(id);

/** The size of the file the video was made from; undefined: nobody wrote it down, and a guess would make the file look new. */
function uploadedSize(video: FileRecord, row: OriginalRow | undefined): number | undefined {
	const known = sizeOr(video.uploadedBytes);
	if (known !== undefined) return known;
	// A copy that was taken from an encoded version later (media/backfill) is not the uploaded file
	if (row && row.keep !== 'backfill') return sizeOr(row.bytes);
	if (stateOf(video) !== 'there') return sizeOr(video.fileSize);
	// Of a video that got another file since, the fingerprint may be the earlier one's
	return video.uploadRound ? undefined : sizeOr(video.sourceFile?.size);
}

const isOwnFile = (row: OriginalRow, size: number | undefined) => size !== undefined && row.bytes === size;

export async function channelVideos(env: ChannelVideosEnv, channelId: string, after: string, limit: number): Promise<{ videos: AdminImportChannelVideo[]; next: string | null }> {
	const size = Math.max(1, Math.min(CHANNEL_VIDEOS_MAX, limit));
	// idx_content_ownership_video_duplicate_scan (channel_id, id)
	const { results } = await env.SEARCH_DB.prepare("SELECT id FROM content_ownership WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 AND id > ? ORDER BY id LIMIT ?")
		.bind(channelId, after, size + 1)
		.all<{ id: string }>();
	const ids = (results ?? []).slice(0, size).map((row) => row.id);
	const next = (results ?? []).length > size ? ids[ids.length - 1] : null;
	if (!ids.length) return { videos: [], next };
	const [records, originals, hashes, matches] = await Promise.all([
		// One that cannot be read just now is listed as unknown: the app never takes it for missing
		Promise.all(ids.map((id) => readVideo(env, id).catch(() => undefined))),
		originalsOf(env, ids),
		byVideo<{ video_id: string; source_revision: string; content_hash: string }>(env, 'SELECT video_id, source_revision, content_hash FROM duplicate_evidence WHERE content_hash IS NOT NULL AND video_id IN (SELECT value FROM json_each(?))', ids),
		byVideo<{ video_id: string; match_json: string }>(env, 'SELECT video_id, match_json FROM yt_import_items WHERE match_json IS NOT NULL AND video_id IN (SELECT value FROM json_each(?))', ids),
	]);
	const videos: AdminImportChannelVideo[] = [];
	ids.forEach((videoId, n) => {
		const video = records[n];
		if (video === undefined) {
			videos.push({ videoId, video: 'unknown' });
			return;
		}
		// The index is behind: it was deleted, or moved to another channel
		if (!video || video.isDeleted || video.channelId !== channelId) return;
		const original = originals.get(videoId);
		const fileSize = uploadedSize(video, original);
		const own = original && isOwnFile(original, fileSize) ? original : undefined;
		const source = video.sourceFile && video.sourceFile.size === fileSize ? video.sourceFile : undefined;
		const fileName = video.originalFilename || source?.name || matchedName(matches.get(videoId)?.match_json, fileSize);
		const evidence = hashes.get(videoId);
		const edgeHash = hashOr(source?.edgeHash) ?? hashOr(own?.edge_hash);
		const sha256 = hashOr(video.sourceSha256) ?? (evidence?.source_revision === String(video.uploadRound ?? 0) ? hashOr(evidence.content_hash) : undefined);
		videos.push({
			videoId,
			video: stateOf(video),
			...(fileSize ? { fileSize } : {}),
			...(fileName ? { fileName: baseName(fileName).slice(0, 500) } : {}),
			...(edgeHash ? { edgeHash } : {}),
			...(sha256 ? { sha256 } : {}),
			...(typeof video.duration === 'number' && video.duration > 0 ? { durationSeconds: video.duration } : {}),
			// With no size, a name is the only other thing to go by
			...(!fileSize && video.title ? { title: video.title } : {}),
			...(!edgeHash && own && !own.deleted_at && env.MEDIA_ORIGINALS ? { hasOriginal: true } : {}),
		});
	});
	return { videos, next };
}

function matchedName(json: string | undefined, size: number | undefined): string | undefined {
	if (!json) return undefined;
	try {
		const match = JSON.parse(json) as { fileName?: unknown; size?: unknown };
		return typeof match.fileName === 'string' && match.fileName && (size === undefined || match.size === size) ? match.fileName : undefined;
	} catch {
		return undefined;
	}
}

interface EdgeHashesParams { channelId: string; videoIds: string[]; at?: number; failed?: string[] }

/**
 * The hashes of these videos of a channel. What is not known yet is queued once: the same request gives the same job (until
 * one of them gets a new file), so an app asks again until nothing is pending. `none`: there is no original to read, it could not be read, or the video is not one
 * of this channel (such an id never reaches the job).
 */
export async function askForEdgeHashes(env: ChannelVideosEnv, channelId: string, videoIds: string[], actorId: string): Promise<AdminImportEdgeHashes> {
	const ids = [...new Set(videoIds)].sort();
	const [originals, records] = await Promise.all([originalsOf(env, ids), Promise.all(ids.map((id) => readVideo(env, id)))]);
	const kept = ids.map((videoId, n) => {
		const video = records[n];
		const row = originals.get(videoId);
		return video && !video.isDeleted && video.channelId === channelId && row && isOwnFile(row, uploadedSize(video, row)) ? row : undefined;
	});
	const open = (row: OriginalRow | undefined): row is OriginalRow => !!row && !row.edge_hash && !row.deleted_at;
	let pending = false;
	if (env.MEDIA_ORIGINALS && kept.some(open)) {
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([EDGE_HASHES_JOB, channelId, actorId, ids.map((videoId, n) => [videoId, kept[n]?.upload_id])])));
		const id = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
		const job = await createJob(env, { id, kind: EDGE_HASHES_JOB, targetKind: 'channel', targetId: channelId, actorId, params: { channelId, videoIds: kept.filter(open).map((row) => row.video_id) } satisfies EdgeHashesParams });
		pending = job.status === 'queued' || job.status === 'running' || job.status === 'retrying';
	}
	return {
		videos: ids.map((videoId, n) => {
			const row = kept[n];
			const edgeHash = hashOr(row?.edge_hash);
			return edgeHash ? { videoId, state: 'known' as const, edgeHash } : { videoId, state: pending && open(row) ? ('pending' as const) : ('none' as const) };
		}),
	};
}

/** One step: a few videos, each saved as soon as it is read. One that fails does not keep the others from theirs. */
export async function runEdgeHashes(env: ChannelVideosEnv, job: Pick<AdminJob, 'params'>): Promise<JobOutcome> {
	const params = job.params as unknown as EdgeHashesParams;
	if (!params?.channelId || !Array.isArray(params.videoIds)) throw new Error(`${EDGE_HASHES_JOB}: missing channelId or videoIds`);
	const at = params.at ?? 0;
	const part = params.videoIds.slice(at, at + EDGE_HASHES_STEP);
	const failed = [...(params.failed ?? [])];
	let error = '';
	if (part.length) {
		const originals = await originalsOf(env, part);
		for (const videoId of part) {
			const row = originals.get(videoId);
			if (!row || row.edge_hash || row.deleted_at) continue;
			try {
				const edgeHash = await edgeHashOfOriginal(env.MEDIA_ORIGINALS!, videoId, row.upload_id, row.bytes);
				// Only on the upload that was read: a new file of the video starts without one
				if (edgeHash) await env.SEARCH_DB.prepare('UPDATE media_originals SET edge_hash = ? WHERE video_id = ? AND upload_id = ? AND edge_hash IS NULL').bind(edgeHash, videoId, row.upload_id).run();
			} catch (e) {
				failed.push(videoId);
				error = `${videoId}: ${e instanceof Error ? e.message : String(e)}`;
			}
		}
	}
	const next = at + part.length;
	const result = { videos: params.videoIds.length, read: next - failed.length, failed: failed.length };
	if (next < params.videoIds.length) return { done: false, params: { ...params, at: next, failed }, result };
	// The failed ones again, with the job's own retries and backoff
	if (failed.length) return { retryError: error || `${failed.length} originals could not be read`, params: { channelId: params.channelId, videoIds: failed }, result };
	return { done: true, result };
}

/** SHA-256 of the first and last MiB of an original, read from its parts; null: it is gone, or a part of it is. */
export async function edgeHashOfOriginal(bucket: R2Bucket, videoId: string, uploadId: string, size: number): Promise<string | null> {
	const object = await withStorageRetry('get', () => bucket.get(originalManifestKey(videoId)));
	if (!object) return null;
	const manifest = await object.json<OriginalManifest>();
	if (manifest.uploadId !== uploadId || manifest.size !== size) return null;
	let parts: OriginalPart[] = partsFromKeys(manifest.partIndex ?? [], videoId, uploadId);
	if (!parts.length || parts.length !== manifest.parts) {
		const objects: { key: string; size: number }[] = [];
		let cursor: string | undefined;
		do {
			const page = await withStorageRetry('list', () => bucket.list({ prefix: `${originalPrefix(videoId)}${uploadId}/`, cursor, limit: 1000 }));
			objects.push(...page.objects.map(({ key, size: bytes }) => ({ key, size: bytes })));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		parts = partsFromKeys(objects, videoId, uploadId);
	}
	const edges = size <= 2 * EDGE_BYTES ? [[0, size - 1]] : [[0, EDGE_BYTES - 1], [size - EDGE_BYTES, size - 1]];
	const bytes = new Uint8Array(edges.reduce((total, [from, to]) => total + to - from + 1, 0));
	let filled = 0;
	for (const [from, to] of edges) {
		for (const range of planOriginalRange(parts, from, to)) {
			const length = range.to - range.from + 1;
			const read = await withStorageRetry('get', () => bucket.get(range.key, { range: { offset: range.from, length } }));
			if (!read) return null;
			const body = new Uint8Array(await read.arrayBuffer());
			if (body.byteLength !== length) return null;
			bytes.set(body, filled);
			filled += length;
		}
	}
	if (filled !== bytes.byteLength) return null;
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
