/**
 * D11: uploading renditions encoded on the creator's (or an importing admin's) computer, without the
 * access check. Two callers decide who may: the public routes (endpoints/video/renditions.ts, owner or
 * `video.edit`) and admin-api's Admin Tools import (routers/admin.router.ts, `imports:manage`).
 *
 * stage → put each file → complete, or cancel; the first transcode then verifies them (prebuilt.ts).
 * A file above PREBUILT_LIMITS.maxFileBytes (a single-file rendition's stream.mp4) is put in parts:
 * `?part=1` … `?part=n`, each partBytes long but the last.
 */
import { PREBUILT_LIMITS, isPrebuiltStagingId, prebuiltPartKey, prebuiltParts, prebuiltStagingPrefix, type PrebuiltUploadState, type VideoObject, type VideoR2State } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { logger } from '../logger';
import { checkPlan, deleteStaging, isStale, manifestKey, missingFiles, newStagingId, readManifest, stagedSizes, tooLate, type PrebuiltManifest } from './prebuilt';

export type WithPrebuilt = VideoObject & { prebuilt?: PrebuiltUploadState; r2?: VideoR2State };

export interface PrebuiltEnv {
	videos: R2Bucket;
	MEDIA_PRIVATE?: R2Bucket;
}

/** What a call answers: a status and either its data or an error code (with detail, e.g. the missing files). */
export type PrebuiltOutcome =
	| { status: 200 | 201; data: Record<string, unknown> }
	| { status: 204 }
	| { status: 400 | 404 | 409 | 503; error: string; detail?: Record<string, unknown> };

const fail = (status: 400 | 404 | 409 | 503, error: string, detail?: Record<string, unknown>): PrebuiltOutcome => ({ status, error, ...(detail ? { detail } : {}) });

export interface StagePlan {
	rungs: string[];
	files: Array<{ path: string; bytes: number }>;
	encoder?: string;
}

async function setState(env: PrebuiltEnv, videoId: string, update: (current: PrebuiltUploadState | undefined) => PrebuiltUploadState | undefined | false): Promise<PrebuiltUploadState | undefined | false> {
	let out: PrebuiltUploadState | undefined | false = false;
	await new R2Repository<WithPrebuilt>(env.videos).updateObject(videoId, (video) => {
		const next = update(video.prebuilt);
		out = next;
		if (next === false) return false;
		if (next) video.prebuilt = next;
		else delete video.prebuilt;
		return true;
	});
	return out;
}

/** Declares the rungs and files; replaces an earlier unfinished staging of the video. */
export async function stageRenditions(env: PrebuiltEnv, video: WithPrebuilt, plan: StagePlan, actorId: string): Promise<PrebuiltOutcome> {
	const bucket = env.MEDIA_PRIVATE;
	if (!bucket) return fail(503, 'storage_unavailable');
	if (tooLate(video.r2)) return fail(409, 'too_late');
	const checked = checkPlan(plan);
	if (!checked.ok) {
		const failed = checked as Extract<typeof checked, { ok: false }>;
		return fail(400, failed.error, failed.detail ? { detail: failed.detail } : undefined);
	}
	const ok = checked as Extract<typeof checked, { ok: true }>;
	const videoId = video.id;
	const stagingId = newStagingId();
	const now = new Date().toISOString();
	const encoder = plan.encoder ? { encoder: plan.encoder } : {};
	const manifest: PrebuiltManifest = { v: 1, videoId, stagingId, rungs: ok.rungs, files: ok.files, createdAt: now, createdBy: actorId, ...encoder };
	await bucket.put(manifestKey(videoId, stagingId), JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
	const state: PrebuiltUploadState = { stagingId, status: 'uploading', rungs: ok.rungs, files: ok.files.length, bytes: ok.bytes, createdAt: now, ...encoder };
	let replaced: string | undefined;
	const written = await setState(env, videoId, (current) => {
		if (current && current.status === 'queued') return false;
		replaced = current?.stagingId;
		return state;
	});
	if (written === false) {
		await deleteStaging(bucket, videoId, stagingId);
		return fail(409, 'too_late');
	}
	if (replaced && replaced !== stagingId) await deleteStaging(bucket, videoId, replaced).catch(() => undefined);
	logger.info('[Renditions] Pre-encoded upload staged', { videoId, stagingId, rungs: ok.rungs.join(','), files: ok.files.length, bytes: ok.bytes, actorId });
	return { status: 201, data: { ...state, maxFileBytes: PREBUILT_LIMITS.maxFileBytes, partBytes: PREBUILT_LIMITS.partBytes } };
}

/** The staging a request names, when it is still the video's current one. */
function currentStaging(env: PrebuiltEnv, video: WithPrebuilt, stagingId: string): { state: PrebuiltUploadState; bucket: R2Bucket } | { outcome: PrebuiltOutcome } {
	if (!isPrebuiltStagingId(stagingId) || video.prebuilt?.stagingId !== stagingId || isStale(video.prebuilt)) return { outcome: fail(404, 'staging_not_found') };
	if (!env.MEDIA_PRIVATE) return { outcome: fail(503, 'storage_unavailable') };
	return { state: video.prebuilt, bucket: env.MEDIA_PRIVATE };
}

/**
 * One declared file, exactly its declared size; a second upload replaces it. A file above one PUT goes up
 * in parts: `part` (1-based) is required for it, refused for any other, and each part must be exactly
 * its size (partBytes, the last one the rest).
 */
export async function putRenditionFile(
	env: PrebuiltEnv,
	video: WithPrebuilt,
	file: { stagingId: string; rung: string; name: string; part?: string | null; contentLength?: string | null; body: ReadableStream<Uint8Array> | null },
): Promise<PrebuiltOutcome> {
	const found = currentStaging(env, video, file.stagingId);
	if ('outcome' in found) return found.outcome;
	if (found.state.status !== 'uploading') return fail(409, 'not_uploading');
	const manifest = await readManifest(found.bucket, video.id, file.stagingId);
	const path = `${file.rung}/${file.name}`;
	const declared = manifest?.files.find((f) => f.path === path);
	if (!declared) return fail(400, 'file_not_declared');
	const parts = prebuiltParts(declared.bytes);
	const givenPart = file.part != null && file.part !== '';
	if (parts.count === 1 && givenPart) return fail(400, 'invalid_part', { parts: 1 });
	let n = 1;
	if (parts.count > 1) {
		n = givenPart && /^[0-9]{1,5}$/.test(file.part!) ? Number(file.part) : 0;
		if (n < 1 || n > parts.count) return fail(400, givenPart ? 'invalid_part' : 'part_required', { parts: parts.count, partBytes: PREBUILT_LIMITS.partBytes });
	}
	const bytes = parts.size(n);
	if (file.contentLength != null && file.contentLength !== '' && Number(file.contentLength) !== bytes) return fail(400, 'size_mismatch');
	const key = parts.count > 1 ? prebuiltPartKey(video.id, file.stagingId, path, n) : `${prebuiltStagingPrefix(video.id, file.stagingId)}${path}`;
	if (!(await storeExactly(found.bucket, key, file.body, bytes))) return fail(400, 'size_mismatch');
	return { status: 204 };
}

type FixedLength = new (length: number) => TransformStream<Uint8Array, Uint8Array>;

/**
 * Stores `body` at `key` when it is exactly `bytes` long; false (nothing stored) when it is not.
 * In a Worker the body streams through a FixedLengthStream into R2, so a 32 MiB part is never held
 * in memory; a body of another length fails the copy and R2 drops the write. An R2 failure throws.
 * Without FixedLengthStream (Node tests) the body is read whole, up to `bytes`.
 */
export async function storeExactly(bucket: Pick<R2Bucket, 'put' | 'delete'>, key: string, body: ReadableStream<Uint8Array> | null, bytes: number): Promise<boolean> {
	const Fixed = (globalThis as { FixedLengthStream?: FixedLength }).FixedLengthStream;
	if (!Fixed || !body || bytes === 0) {
		const data = await readAtMost(body, bytes);
		if (!data || data.byteLength !== bytes) return false;
		await bucket.put(key, data);
		return true;
	}
	// Count what the client sends: a body of another length (or one that breaks off) is its fault;
	// a failed write with the body still exact is R2's.
	const reader = body.getReader();
	let seen = 0;
	let wrong = false;
	const counted = new ReadableStream<Uint8Array>({
		async pull(controller) {
			let read: ReadableStreamReadResult<Uint8Array>;
			try {
				read = await reader.read();
			} catch (error) {
				wrong = true;
				throw error;
			}
			if (read.done) {
				if (seen !== bytes) wrong = true;
				controller.close();
				return;
			}
			seen += read.value.byteLength;
			if (seen > bytes) wrong = true;
			controller.enqueue(read.value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	const { readable, writable } = new Fixed(bytes);
	const stop = new AbortController();
	const piping = counted.pipeTo(writable, { signal: stop.signal }).then(
		() => null,
		(error: unknown) => ({ error }),
	);
	const stored = await bucket.put(key, readable).then(
		() => null,
		(error: unknown) => ({ error }),
	);
	if (stored) {
		stop.abort(stored.error);
		if (!readable.locked) void readable.cancel(stored.error).catch(() => undefined);
		await piping;
		if (wrong) return false;
		throw stored.error;
	}
	if ((await piping) || wrong) {
		await bucket.delete(key).catch(() => undefined);
		return false;
	}
	return true;
}

/**
 * The body, when it is at most `limit` bytes; null as soon as it is longer (the rest is never read, so a body
 * without a length, or with a false one, cannot make the Worker buffer more than the declared size).
 */
export async function readAtMost(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
	if (!body) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	const reader = body.getReader();
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	// Joined once the whole body is in: memory follows what arrived, never the declared size
	const out = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

/** Every declared file is there: the renditions wait for the original upload's transcode. */
export async function completeRenditions(env: PrebuiltEnv, video: WithPrebuilt, stagingId: string): Promise<PrebuiltOutcome> {
	const found = currentStaging(env, video, stagingId);
	if ('outcome' in found) return found.outcome;
	if (tooLate(video.r2)) return fail(409, 'too_late');
	if (found.state.status !== 'uploading') return { status: 200, data: { ...found.state } };
	const manifest = await readManifest(found.bucket, video.id, stagingId);
	if (!manifest) return fail(404, 'staging_not_found');
	const missing = missingFiles(manifest, await stagedSizes(found.bucket, video.id, stagingId));
	if (missing.length) return fail(409, 'files_missing', { missing });
	const state = await setState(env, video.id, (current) => (current?.stagingId === stagingId && current.status === 'uploading' ? { ...current, status: 'ready' } : false));
	if (state === false || !state) return fail(404, 'staging_not_found');
	logger.info('[Renditions] Pre-encoded upload ready', { videoId: video.id, stagingId });
	return { status: 200, data: { ...state } };
}

/** Drops the staged files; the server encodes the video itself. */
export async function cancelRenditions(env: PrebuiltEnv, video: WithPrebuilt, stagingId: string): Promise<PrebuiltOutcome> {
	const found = currentStaging(env, video, stagingId);
	if ('outcome' in found) return found.outcome;
	if (found.state.status === 'queued') return fail(409, 'too_late');
	const cleared = await setState(env, video.id, (current) => (current?.stagingId === stagingId && current.status !== 'queued' ? undefined : false));
	if (cleared === false) return fail(409, 'too_late');
	await deleteStaging(found.bucket, video.id, stagingId);
	return { status: 200, data: {} };
}
