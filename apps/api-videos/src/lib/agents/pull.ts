/**
 * URL pulls (wiki AUN-AGENTS §6.3): `POST /api/videos/upload/pull` (endpoints/video/uploadPull.ts)
 * checks the link (pull-preflight.ts), starts a normal upload for the caller (counted against
 * their tier like any upload) and queues the copy here:
 *
 *   video-pull queue ─► runPullStep: the next stretch of the file into the originals bucket
 *                       (importSources copyStepToOriginals, every hop's address checked again)
 *                       ─► more to copy: queued again; all stored: Bunny (when targeted), then
 *                          markUploadComplete (processing, transcode, review, moderation)
 *   a failed step      ─► retried with backoff (3 retries), then the dead-letter queue
 *   dead letter / 404  ─► failPull: the upload is flagged failed (session refunded, uploader told)
 *
 * The job's state is in D1 video_pull_jobs (migration 0144), listed for the admin in Operations ->
 * Troubleshooting (feature job `video_pull_ingest`). The link is kept only while the pull runs.
 */
import { copyStepToOriginals, finishOriginalUpload, type ImportVideoEnv } from '../importSources/video';
import { r2UploadOffset } from '../media/r2-tus';
import { flagNeedsReupload, type UploadLifecycleEnv } from '../uploads/lifecycle';
import R2Repository from '../r2Repo';
import { logger } from '../logger';
import { PULL_MAX_BYTES, pullHopGuard, resolveOverHttps, type PullProblem } from './pull-preflight';
import { ownerUploadLimits } from '../uploads/owner-limits';
import { AGENT_PULL_MAX_RETRIES, type VideoObject } from '@al-ummah/shared-types';

export const VIDEO_PULL_KIND = 'video_pull';
/** Retries of a failed step before the dead-letter queue (wrangler max_retries) */
export const PULL_MAX_RETRIES = AGENT_PULL_MAX_RETRIES;

export interface PullMessage {
	kind: typeof VIDEO_PULL_KIND;
	videoId: string;
}

export type PullStatus = 'queued' | 'pulling' | 'done' | 'failed';
export type PullFailure = Exclude<PullProblem, 'invalid_url'> | 'media_unavailable';

export interface PullJob {
	videoId: string;
	userId: string;
	channelId: string;
	clientId: string | null;
	sourceUrl: string | null;
	sourceHost: string;
	uploadKey: string;
	bytes: number;
	stored: number;
	status: PullStatus;
	attempts: number;
	errorCode: string | null;
	errorDetail: string | null;
	createdAt: string;
	updatedAt: string;
}

interface PullRow {
	video_id: string;
	user_id: string;
	channel_id: string;
	client_id: string | null;
	source_url: string | null;
	source_host: string;
	upload_key: string;
	bytes: number;
	stored: number;
	status: PullStatus;
	attempts: number;
	error_code: string | null;
	error_detail: string | null;
	created_at: string;
	updated_at: string;
}

const toJob = (r: PullRow): PullJob => ({
	videoId: r.video_id,
	userId: r.user_id,
	channelId: r.channel_id,
	clientId: r.client_id,
	sourceUrl: r.source_url,
	sourceHost: r.source_host,
	uploadKey: r.upload_key,
	bytes: Number(r.bytes),
	stored: Number(r.stored),
	status: r.status,
	attempts: Number(r.attempts),
	errorCode: r.error_code,
	errorDetail: r.error_detail,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
});

export interface PullEnv extends ImportVideoEnv, UploadLifecycleEnv {
	SEARCH_DB?: D1Database;
	VIDEO_INGEST_PULL_QUEUE?: Queue<PullMessage>;
}

const db = (env: PullEnv) => {
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	return env.SEARCH_DB;
};

/** The parts key of a pull's original (src/<videoId>/<uploadKey>/<offset>, as the TUS proxy writes). */
export async function pullUploadKey(videoId: string, url: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pull:${videoId}:${url}`));
	return `pull${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 28)}`;
}

export async function readPullJob(env: PullEnv, videoId: string): Promise<PullJob | null> {
	const row = await db(env).prepare('SELECT * FROM video_pull_jobs WHERE video_id = ?').bind(videoId).first<PullRow>();
	return row ? toJob(row) : null;
}

/** Records a new pull (or, on a retried request for the same file, starts it over). */
export async function createPullJob(
	env: PullEnv,
	input: { videoId: string; userId: string; channelId: string; clientId?: string | null; url: string; bytes: number },
	now = new Date().toISOString(),
): Promise<PullJob> {
	const uploadKey = await pullUploadKey(input.videoId, input.url);
	const host = new URL(input.url).hostname;
	await db(env)
		.prepare(
			`INSERT INTO video_pull_jobs (video_id, user_id, channel_id, client_id, source_url, source_host, upload_key, bytes, stored, status, attempts, error_code, error_detail, created_at, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, 'queued', 0, NULL, NULL, ?9, ?9)
			 ON CONFLICT (video_id) DO UPDATE SET source_url = excluded.source_url, source_host = excluded.source_host, upload_key = excluded.upload_key,
			   bytes = excluded.bytes, stored = 0, attempts = 0, status = 'queued', error_code = NULL, error_detail = NULL, updated_at = excluded.updated_at
			 WHERE video_pull_jobs.status IN ('queued', 'pulling', 'failed')`,
		)
		.bind(input.videoId, input.userId, input.channelId, input.clientId ?? null, input.url, host, uploadKey, input.bytes, now)
		.run();
	return (await readPullJob(env, input.videoId))!;
}

async function updatePull(env: PullEnv, videoId: string, set: Partial<Pick<PullRow, 'stored' | 'status' | 'attempts' | 'error_code' | 'error_detail'>> & { clearUrl?: boolean }, now = new Date().toISOString()) {
	const fields: string[] = [];
	const values: unknown[] = [];
	for (const [k, v] of Object.entries(set)) {
		if (k === 'clearUrl') continue;
		fields.push(`${k} = ?`);
		values.push(v);
	}
	if (set.clearUrl) fields.push('source_url = NULL');
	fields.push('updated_at = ?');
	values.push(now, videoId);
	await db(env).prepare(`UPDATE video_pull_jobs SET ${fields.join(', ')} WHERE video_id = ?`).bind(...values).run();
}

export async function enqueuePull(env: PullEnv, videoId: string, delaySeconds?: number): Promise<void> {
	if (!env.VIDEO_INGEST_PULL_QUEUE) throw new Error('VIDEO_INGEST_PULL_QUEUE is not bound');
	await env.VIDEO_INGEST_PULL_QUEUE.send({ kind: VIDEO_PULL_KIND, videoId }, delaySeconds ? { delaySeconds } : undefined);
}

export type PullStepOutcome = { status: 'done' } | { status: 'continue'; stored: number } | { status: 'failed'; code: PullFailure } | { status: 'skipped' };

export interface PullDeps {
	fetch?: typeof fetch;
	resolve?: (host: string) => Promise<string[]>;
	/** Test seams over the originals bucket (Workers streams) */
	copy?: typeof copyStepToOriginals;
	finish?: typeof finishOriginalUpload;
	storedBytes?: (videoId: string, uploadKey: string) => Promise<number>;
	ownerLimits?: typeof ownerUploadLimits;
}

/** One step of a pull: the next stretch of the file, or the finish. Throws on a retryable failure. */
export async function runPullStep(env: PullEnv, videoId: string, deps: PullDeps = {}): Promise<PullStepOutcome> {
	const f = deps.fetch ?? fetch;
	const job = await readPullJob(env, videoId);
	if (!job || job.status === 'done' || job.status === 'failed') return { status: 'skipped' };
	const record = await new R2Repository<VideoObject & { uploadStatus?: string; isDeleted?: boolean }>(env.videos).getObject(videoId);
	if (!record || record.isDeleted) {
		await updatePull(env, videoId, { status: 'failed', error_code: 'media_unavailable', clearUrl: true });
		return { status: 'failed', code: 'media_unavailable' };
	}
	// Completed some other way (or stopped): nothing left to copy
	if (record.uploadStatus && !['initiated', 'uploading'].includes(record.uploadStatus)) {
		await updatePull(env, videoId, { status: 'done', clearUrl: true });
		return { status: 'done' };
	}
	if (!job.sourceUrl) throw new Error('The pull has no source link');
	const offset = await (deps.storedBytes ?? ((id, key) => r2UploadOffset(env as never, id, key)))(videoId, job.uploadKey);
	if (offset === 0) {
		// Checked again before the first byte (#1429): the owner's plan may have changed since the link was taken
		const limits = await (deps.ownerLimits ?? ownerUploadLimits)(env, record as never);
		const max = Math.min(PULL_MAX_BYTES, limits?.maxFileBytes ?? PULL_MAX_BYTES);
		if (job.bytes > max) return failPull(env, videoId, 'pull_source_too_large', `The file is ${job.bytes} bytes; the plan allows ${max}`);
	}
	await updatePull(env, videoId, { status: 'pulling' });
	if (offset < job.bytes) {
		const guard = pullHopGuard(deps.resolve ?? ((host) => resolveOverHttps(host, f)));
		const step = await (deps.copy ?? copyStepToOriginals)(env, { videoId, uploadKey: job.uploadKey, url: job.sourceUrl, bytes: job.bytes, offset }, f, guard);
		if (step.status === 'gone') return failPull(env, videoId, 'pull_source_404', `The link answered ${step.httpStatus}`);
		if (step.status === 'continue') {
			await updatePull(env, videoId, { stored: step.stored });
			return { status: 'continue', stored: step.stored };
		}
	}
	await (deps.finish ?? finishOriginalUpload)(env, record, { videoId, userId: job.userId, uploadKey: job.uploadKey, bytes: job.bytes }, f);
	await updatePull(env, videoId, { status: 'done', stored: job.bytes, error_code: null, error_detail: null, clearUrl: true });
	logger.info('[Pull] Video pulled', { videoId, bytes: job.bytes, host: job.sourceHost });
	return { status: 'done' };
}

/** What a thrown step error means for the person (the job retries it first). */
export function pullFailureOf(error: unknown): PullFailure {
	const message = error instanceof Error ? error.message : String(error);
	if (/did not answer in time|stopped arriving|timed? ?out/i.test(message)) return 'pull_timeout';
	if (/too large/i.test(message)) return 'pull_source_too_large';
	return 'pull_source_unreachable';
}

/** The pull can't finish: the upload is flagged failed (its session refunded, the uploader told). */
export async function failPull(env: PullEnv, videoId: string, code: PullFailure, detail?: string): Promise<PullStepOutcome> {
	await updatePull(env, videoId, { status: 'failed', error_code: code, error_detail: detail?.slice(0, 300) ?? null, clearUrl: true });
	const flagged = await flagNeedsReupload(env, videoId, { reason: `The video could not be pulled from its link (${code})`, source: 'sweep' }).catch((error) => {
		logger.error('[Pull] Could not flag the failed upload', { videoId, error: error instanceof Error ? error.message : String(error) });
		return 'missing' as const;
	});
	logger.warn('[Pull] Pull failed', { videoId, code, flagged });
	return { status: 'failed', code };
}

/** Backoff of a failed step: 30 s, 2 min, 8 min. */
export const pullRetryDelay = (attempts: number) => Math.min(8 * 60, 30 * 4 ** Math.max(0, attempts - 1));

/** The video-pull queue: one message per invocation (max_batch_size 1). */
export async function handlePullBatch(batch: MessageBatch<unknown>, env: PullEnv, deps: PullDeps = {}): Promise<void> {
	for (const message of batch.messages) {
		const body = message.body as Partial<PullMessage> | null;
		if (body?.kind !== VIDEO_PULL_KIND || typeof body.videoId !== 'string') {
			message.ack();
			continue;
		}
		try {
			const outcome = await runPullStep(env, body.videoId, deps);
			if (outcome.status === 'continue') await enqueuePull(env, body.videoId);
			message.ack();
		} catch (error) {
			const code = pullFailureOf(error);
			const detail = error instanceof Error ? error.message : String(error);
			await updatePull(env, body.videoId, { attempts: message.attempts, error_code: code, error_detail: detail.slice(0, 300) }).catch(() => undefined);
			logger.warn('[Pull] Step failed; retrying', { videoId: body.videoId, attempt: message.attempts, code });
			message.retry({ delaySeconds: pullRetryDelay(message.attempts) });
		}
	}
}

/** The dead-letter queue: every retry failed. The last error decides what the person is told. */
export async function handlePullDeadLetters(batch: MessageBatch<unknown>, env: PullEnv): Promise<void> {
	for (const message of batch.messages) {
		const body = message.body as Partial<PullMessage> | null;
		if (body?.kind === VIDEO_PULL_KIND && typeof body.videoId === 'string') {
			try {
				const job = await readPullJob(env, body.videoId);
				if (job && job.status !== 'done' && job.status !== 'failed') {
					const code = (['pull_timeout', 'pull_source_unreachable', 'pull_source_too_large', 'pull_source_404'] as const).find((c) => c === job.errorCode) ?? 'pull_source_unreachable';
					await failPull(env, body.videoId, code, job.errorDetail ?? undefined);
				}
			} catch (error) {
				logger.error('[Pull] Dead letter not handled', { videoId: body.videoId, error: error instanceof Error ? error.message : String(error) });
				message.retry();
				continue;
			}
		}
		message.ack();
	}
}

export const isPullQueue = (name: string) => /^al-ummah-now-video-pull(-(qa|stage|preview))?$/.test(name);
export const isPullDeadLetterQueue = (name: string) => /^al-ummah-now-video-pull-dlq(-(qa|stage|preview))?$/.test(name);

/** Operations -> Troubleshooting: the newest pulls, or one video's. Never the link itself. */
export async function listPullJobs(env: PullEnv, options: { status?: PullStatus; videoId?: string; limit?: number } = {}): Promise<Array<Omit<PullJob, 'sourceUrl'>>> {
	const limit = Math.min(100, Math.max(1, options.limit ?? 50));
	const stmt = options.videoId
		? db(env).prepare('SELECT * FROM video_pull_jobs WHERE video_id = ?').bind(options.videoId)
		: options.status
			? db(env).prepare('SELECT * FROM video_pull_jobs WHERE status = ? ORDER BY updated_at DESC LIMIT ?').bind(options.status, limit)
			: db(env).prepare('SELECT * FROM video_pull_jobs ORDER BY updated_at DESC LIMIT ?').bind(limit);
	const { results } = await stmt.all<PullRow>();
	return (results ?? []).map((row) => {
		const { sourceUrl: _url, ...rest } = toJob(row);
		return rest;
	});
}

/** An erased account's pulls. */
export async function erasePullJobs(database: D1Database, userId: string): Promise<number> {
	// The ids, not `changes`: D1 counts the rows the table's triggers write too
	const { results } = await database.prepare('DELETE FROM video_pull_jobs WHERE user_id = ? RETURNING video_id').bind(userId).all();
	return results.length;
}
