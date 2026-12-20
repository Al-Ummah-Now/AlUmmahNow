/**
 * "Make missing MP4s (most viewed first)" (shared-types mp4-missing.ts): the run a super admin starts on the
 * videos admin's Media › Progressive MP4s tab. It gives every public video whose R2 rendition has no
 * progressive MP4 the remux-only job (apps/media Transcoder.remuxMp4: stream copy, no encode), most viewed
 * first, so the videos people watch and share play natively in X and are search's contentUrl sooner.
 *
 * - Pages: public, ready videos by views (mp4PageIds 'views': media_jobs joined to search_videos), one page
 *   per message on the processing-check queue (index.ts queue()), like the HDR check. The run is in
 *   global_settings `ops/mp4-missing/latest.json`.
 * - Safe to press twice: a run that is still going is returned, not started again. Each video is claimed
 *   (claimMp4Remux, `ops/mp4-remux/<id>.json`) before its job is sent, so this run, X's stream
 *   (x-stream.ts) and an earlier run never queue the same video twice within MP4_CLAIM_WINDOW_MS.
 * - The jobs go on the existing transcode queue (retries with backoff, then its dead-letter queue). Their
 *   ends come back on POST /internal/media/mp4 (applyMp4Event), which records each outcome of a job this
 *   run queued (recordMp4Outcome: `ops/mp4-missing/runs/<runId>/{done,failed}/<videoId>`). A job that gave
 *   up is also an Errors page item with Retry ("Make the MP4 again", retryMp4); when that Retry succeeds the
 *   video moves from failed to done here too.
 */
import { z } from 'zod';
import { RecordId } from '../../validation/identifiers';
import {
	emptyMp4MissingCounts,
	MP4_MISSING_MAX_FAILURES,
	MP4_MISSING_RUN_PREFIX,
	mp4NeedsActionKey,
	type Mp4JobMessage,
	type Mp4MissingCounts,
	type Mp4MissingFailure,
	type Mp4MissingRun,
	shortVideoTitle,
} from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { classifyForMp4, JOB_SPACING_SECONDS, mp4JobFor, mp4PageIds } from './mp4-backfill';
import type { MediaEnv } from './r2-delivery';

export const MP4_MISSING_KIND = 'mp4-missing';
const RUN_KEY = 'ops/mp4-missing/latest.json';
const CLAIM_PREFIX = 'ops/mp4-remux/';
const OUTCOME_PREFIX = 'ops/mp4-missing/runs/';
const PAGE = 20;
/** A run whose last page is older than this died; another may start. Longer than the longest page delay. */
export const MP4_MISSING_STALE_MS = 30 * 60_000;
/** One remux per video in this window, whoever asks (the job itself retries in the media queue). */
export const MP4_CLAIM_WINDOW_MS = 6 * 60 * 60 * 1000;
/** The next page waits until this page's jobs have started (they are spaced JOB_SPACING_SECONDS apart). */
const MAX_PAGE_DELAY_SECONDS = 15 * 60;
/** Outcome objects listed per GET (each kind). */
const MAX_LISTED = 5000;

type Env = Pick<MediaEnv, 'videos' | 'SEARCH_DB' | 'TRANSCODE_QUEUE' | 'MEDIA_PUBLIC_HOST' | 'PROCESSING_CHECK_QUEUE' | 'global_settings'>;

export interface Mp4MissingMessage {
	kind: typeof MP4_MISSING_KIND;
	runId: string;
	page: number;
	cursor: string | null;
}

const Body = z.object({
	kind: z.literal(MP4_MISSING_KIND),
	runId: RecordId.min(8).max(64),
	page: z.number().int().nonnegative(),
	cursor: z.string().max(4096).nullable(),
}).strict();

export function isMp4MissingMessage(body: unknown): body is Mp4MissingMessage {
	return Body.safeParse(body).success;
}

/** Stored with the run: the next page to record, so a redelivered page counts nothing twice. */
type StoredRun = Omit<Mp4MissingRun, 'outcomes' | 'failures'> & { nextPage: number };

const json = { httpMetadata: { contentType: 'application/json' } };

// ---------------------------------------------------------------------------
// Claims: one remux per video per window, whoever asks
// ---------------------------------------------------------------------------

export interface Mp4Claim {
	at: string;
	jobId: string;
	rev: string;
	/** The admin run (MP4_MISSING_RUN_PREFIX) whose outcome this job's end is recorded for, if any */
	runId?: string;
}

const claimKey = (videoId: string) => `${CLAIM_PREFIX}${videoId}.json`;

async function readClaim(bucket: R2Bucket, videoId: string): Promise<Mp4Claim | null> {
	const stored = await bucket.get(claimKey(videoId)).catch(() => null);
	return stored ? ((await stored.json().catch(() => null)) as Mp4Claim | null) : null;
}

/**
 * The remux-only job for this video, claimed: null when it has its MP4 or no ready rendition, or (unless
 * `force`, an admin's Retry) another request claimed it within MP4_CLAIM_WINDOW_MS. The claim is written
 * before the caller sends the job, so a second request meanwhile does not queue a second job. A forced claim
 * keeps the earlier claim's admin run, so a successful Retry is recorded for that run.
 */
export async function claimMp4Remux(
	env: Pick<MediaEnv, 'global_settings'>,
	video: Parameters<typeof mp4JobFor>[0],
	source: string,
	now = new Date(),
	opts: { force?: boolean } = {},
): Promise<{ job: Mp4JobMessage | null; why?: 'not a candidate' | 'already queued' }> {
	const job = mp4JobFor(video, source, now);
	if (!job) return { job: null, why: 'not a candidate' };
	if (!env.global_settings) return { job };
	const last = await readClaim(env.global_settings, video.id);
	if (!opts.force && last?.at && now.getTime() - Date.parse(last.at) < MP4_CLAIM_WINDOW_MS) return { job: null, why: 'already queued' };
	const runId = source.startsWith(MP4_MISSING_RUN_PREFIX) ? source : last?.runId;
	const claim: Mp4Claim = { at: now.toISOString(), jobId: job.jobId, rev: job.rev, ...(runId ? { runId } : {}) };
	await env.global_settings.put(claimKey(video.id), JSON.stringify(claim), json);
	return { job };
}

/**
 * Sends a claimed job; when the send fails the claim is released (if still this job's), so the retry of the
 * page or request queues it after all instead of finding it "already queued".
 */
export async function sendClaimedMp4Job(
	env: Pick<MediaEnv, 'global_settings'>,
	queue: { send(body: Mp4JobMessage, options?: { delaySeconds?: number }): Promise<unknown> },
	job: Mp4JobMessage,
	options?: { delaySeconds?: number },
): Promise<void> {
	try {
		await queue.send(job, options);
	} catch (error) {
		const claim = env.global_settings ? await readClaim(env.global_settings, job.videoId) : null;
		if (claim?.jobId === job.jobId) await env.global_settings!.delete(claimKey(job.videoId)).catch(() => undefined);
		throw error;
	}
}

const outcomeKey = (runId: string, kind: 'done' | 'failed', videoId: string) => `${OUTCOME_PREFIX}${runId}/${kind}/${videoId}`;

/**
 * Records a remux job's end for the admin run that queued it (applyMp4Event): `done` (the MP4 is on the
 * video now) or `failed` (the media queue gave up). Nothing for a job no run claimed, or a stale one.
 */
export async function recordMp4Outcome(
	env: Pick<MediaEnv, 'global_settings'>,
	ev: { videoId: string; jobId: string },
	outcome: 'done' | 'failed',
	title: string | null,
	now = new Date(),
): Promise<boolean> {
	if (!env.global_settings) return false;
	const claim = await readClaim(env.global_settings, ev.videoId);
	if (!claim?.runId?.startsWith(MP4_MISSING_RUN_PREFIX) || claim.jobId !== ev.jobId) return false;
	const other = outcome === 'done' ? 'failed' : 'done';
	await env.global_settings.put(outcomeKey(claim.runId, outcome, ev.videoId), JSON.stringify({ at: now.toISOString() }), {
		...json,
		customMetadata: { at: now.toISOString(), ...(title ? { title: shortVideoTitle(title, 120) } : {}) },
	});
	await env.global_settings.delete(outcomeKey(claim.runId, other, ev.videoId));
	return true;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

async function readRun(env: Env): Promise<StoredRun | null> {
	if (!env.global_settings) throw new Error('global_settings bucket is not bound');
	const stored = await env.global_settings.get(RUN_KEY);
	return stored ? ((await stored.json()) as StoredRun) : null;
}

const writeRun = (env: Env, run: StoredRun) => env.global_settings!.put(RUN_KEY, JSON.stringify(run), json);

function publicRun({ nextPage: _page, ...run }: StoredRun): Mp4MissingRun {
	return run;
}

/** Starts a run, or returns the one still going (started: false): pressing twice queues nothing twice. */
export async function startMp4Missing(env: Env, actorId: string, now = new Date()): Promise<{ started: boolean; run: Mp4MissingRun }> {
	const last = await readRun(env);
	if (last?.status === 'running' && now.getTime() - Date.parse(last.updatedAt) < MP4_MISSING_STALE_MS) {
		return { started: false, run: await withOutcomes(env, last) };
	}
	if (!env.PROCESSING_CHECK_QUEUE) throw new Error('PROCESSING_CHECK_QUEUE is not bound');
	if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE is not bound');
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	const at = now.toISOString();
	const run: StoredRun = { runId: `${MP4_MISSING_RUN_PREFIX}${crypto.randomUUID()}`, status: 'running', startedAt: at, updatedAt: at, startedBy: actorId, counts: emptyMp4MissingCounts(), nextPage: 0 };
	// Queued first: a send that fails leaves no run that says it is running. The first page waits for the
	// record if it comes before it (handleMp4MissingMessage)
	await env.PROCESSING_CHECK_QUEUE.send({ kind: MP4_MISSING_KIND, runId: run.runId, page: 0, cursor: null } satisfies Mp4MissingMessage);
	await writeRun(env, run);
	logger.info('[Mp4Missing] Started', { runId: run.runId, actorId });
	return { started: true, run: publicRun(run) };
}

async function listOutcomes(bucket: R2Bucket, runId: string, kind: 'done' | 'failed', keep: number) {
	const prefix = `${OUTCOME_PREFIX}${runId}/${kind}/`;
	let count = 0;
	let cursor: string | undefined;
	const kept: Mp4MissingFailure[] = [];
	do {
		const page = await bucket.list({ prefix, cursor, limit: 1000, include: ['customMetadata'] } as R2ListOptions);
		for (const obj of page.objects) {
			count++;
			if (kept.length < keep) {
				const videoId = obj.key.slice(prefix.length);
				kept.push({ videoId, title: obj.customMetadata?.title ?? null, at: obj.customMetadata?.at ?? obj.uploaded?.toISOString?.() ?? '', errorKey: mp4NeedsActionKey(videoId) });
			}
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor && count < MAX_LISTED);
	return { count, kept };
}

async function withOutcomes(env: Env, stored: StoredRun): Promise<Mp4MissingRun> {
	const bucket = env.global_settings!;
	const [done, failed] = await Promise.all([listOutcomes(bucket, stored.runId, 'done', 0), listOutcomes(bucket, stored.runId, 'failed', MP4_MISSING_MAX_FAILURES)]);
	return {
		...publicRun(stored),
		outcomes: { done: done.count, failed: failed.count, pending: Math.max(0, stored.counts.queued - done.count - failed.count) },
		failures: failed.kept,
	};
}

/** The latest run with what became of its jobs, or null. */
export async function readMp4Missing(env: Env): Promise<Mp4MissingRun | null> {
	const stored = await readRun(env);
	return stored ? withOutcomes(env, stored) : null;
}

/** One page: claim and queue the remux of each public video without its MP4, most viewed first. */
export async function runMp4MissingPage(env: Env, runId: string, cursor: string | null, now = new Date()): Promise<{ counts: Mp4MissingCounts; nextCursor: string | null }> {
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE is not bound');
	const page = await mp4PageIds(env.SEARCH_DB, 'views', cursor, PAGE);
	const repo = new R2Repository<Parameters<typeof mp4JobFor>[0]>(env.videos);
	const counts = emptyMp4MissingCounts();
	let spacing = 0;
	for (const id of page.ids) {
		counts.scanned++;
		const video = await repo.getObject(id);
		const item = classifyForMp4(env, id, video as never);
		if (item.state === 'has-mp4') {
			counts.hasMp4++;
			continue;
		}
		if (item.state !== 'candidate' || !video) {
			counts.skipped++;
			continue;
		}
		const { job, why } = await claimMp4Remux(env, { ...video, id }, runId, now);
		if (!job) {
			if (why === 'already queued') counts.alreadyQueued++;
			else counts.skipped++;
			continue;
		}
		await sendClaimedMp4Job(env, env.TRANSCODE_QUEUE, job, spacing ? { delaySeconds: spacing } : undefined);
		spacing += JOB_SPACING_SECONDS;
		counts.queued++;
	}
	return { counts, nextCursor: page.nextCursor };
}

interface QueueMessageLike {
	body: unknown;
	attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

/** Consumer for one page (index.ts queue()). A page of another run, or already recorded, is dropped. */
export async function handleMp4MissingMessage(env: Env, msg: QueueMessageLike, now = new Date()): Promise<void> {
	const body = msg.body as Mp4MissingMessage;
	try {
		const run = await readRun(env);
		// The first page can come before its run is recorded (it is queued first): it waits a little
		if ((!run || run.runId !== body.runId) && body.page === 0 && msg.attempts < 4) {
			msg.retry({ delaySeconds: 5 });
			return;
		}
		if (!run || run.runId !== body.runId || run.status === 'done' || body.page < run.nextPage) {
			msg.ack();
			return;
		}
		if (body.page > run.nextPage) {
			msg.retry({ delaySeconds: 10 });
			return;
		}
		const page = await runMp4MissingPage(env, run.runId, body.cursor, now);
		for (const key of Object.keys(page.counts) as Array<keyof Mp4MissingCounts>) run.counts[key] += page.counts[key];
		run.nextPage = body.page + 1;
		run.updatedAt = now.toISOString();
		if (!page.nextCursor) {
			run.status = 'done';
			run.finishedAt = run.updatedAt;
		}
		// Recorded before the next page is queued: a redelivered page finds itself recorded and queues no job
		// twice (its videos are claimed besides)
		await writeRun(env, run);
		if (page.nextCursor) {
			const delaySeconds = Math.min(MAX_PAGE_DELAY_SECONDS, Math.max(5, page.counts.queued * JOB_SPACING_SECONDS));
			await env.PROCESSING_CHECK_QUEUE!.send({ ...body, page: body.page + 1, cursor: page.nextCursor } satisfies Mp4MissingMessage, { delaySeconds });
		}
		logger.info('[Mp4Missing] Page done', { runId: run.runId, page: body.page, counts: page.counts, done: run.status === 'done' });
		msg.ack();
	} catch (error) {
		logger.warn('[Mp4Missing] Page failed; retrying', { runId: body.runId, page: body.page, attempts: msg.attempts, error: error instanceof Error ? error.message : String(error) });
		msg.retry({ delaySeconds: Math.min(300, 30 * 2 ** Math.max(0, msg.attempts - 1)) });
	}
}
