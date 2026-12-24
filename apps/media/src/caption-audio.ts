/**
 * A caption job's audio (AUN-CAPTIONS §5.2), for a video of any length: pure helpers of
 * Transcoder.extractCaptionAudio and the queue consumer (index.ts handleCaptionAudioJob).
 *
 * The container extracts one window of chunks per call (container/review.mjs captionAudioWindow).
 * The Durable Object calls again for the next window until the audio ends or the delivery's time
 * is up; then the consumer sends the job on from the next chunk, so no delivery runs longer than a
 * queue consumer may, and a failure redoes one window, never the whole video.
 */
import { CAPTION_AUDIO_WINDOW_CHUNKS, type CaptionAudioJobMessage, type CaptionAudioReport } from '@al-ummah/shared-types';
import { errorText, log, type Env } from './env';
import { liveReviewQueueAction } from './jobs';
import type { Mp4Outcome } from './transcoder';
import { captionAudioWanted, reportCaptionAudio } from './videos-api';

/**
 * One delivery's end. `source`: the media it read, as the job names it ('' = as uploaded). The report and the next
 * delivery say this, never what the job asked for: a Durable Object from before `studioSource` leaves it out, and what
 * it read was the original.
 */
export type CaptionAudioOutcome = (Mp4Outcome | { outcome: 'more'; fromChunk: number; durationSeconds?: number }) & { source?: string };

/** How long one delivery keeps extracting windows before it sends the job on (a consumer may run 15 minutes). */
export const CAPTION_AUDIO_DELIVERY_MS = 8 * 60_000;

/**
 * The container's answer to one window: the manifest when it was the last window, else where the
 * next one starts. Null when the answer is not usable, or names no progress (a next chunk that is
 * not past this window's first): the caller treats it as a failure, never as a loop.
 */
export function captionAudioStep(
	body: { manifestKey?: unknown; last?: unknown; nextChunk?: unknown; durationSeconds?: unknown },
	fromChunk: number,
	prefix: string,
): { last: true; manifestKey: string } | { last: false; nextChunk: number; durationSeconds?: number } | null {
	// An older container answers the whole video at once: a manifest and no `last`
	const last = body.last === true || (body.last === undefined && typeof body.manifestKey === 'string');
	if (last) return typeof body.manifestKey === 'string' && body.manifestKey.startsWith(prefix) ? { last: true, manifestKey: body.manifestKey } : null;
	const next = body.nextChunk;
	if (body.last !== false || typeof next !== 'number' || !Number.isSafeInteger(next) || next <= fromChunk) return null;
	const seconds = typeof body.durationSeconds === 'number' && Number.isFinite(body.durationSeconds) && body.durationSeconds > 0 ? body.durationSeconds : undefined;
	return { last: false, nextChunk: next, ...(seconds ? { durationSeconds: seconds } : {}) };
}

/** The container's answer to one window: its HTTP status and body. */
export type CaptionAudioWindow = (request: { fromChunk: number; chunks: number; durationSeconds?: number }) => Promise<{
	ok: boolean;
	status: number;
	body: { manifestKey?: unknown; last?: unknown; nextChunk?: unknown; durationSeconds?: unknown; error?: string; fatal?: boolean };
}>;

/**
 * One delivery: windows until the audio ends (reported) or the delivery's time is up. A window that fails after
 * progress ends it with `more`, so the job goes on from that window, which then has its own retries.
 */
export async function extractCaptionWindows(
	msg: CaptionAudioJobMessage,
	extract: CaptionAudioWindow,
	report: (body: CaptionAudioReport) => Promise<void>,
	deliveryMs = CAPTION_AUDIO_DELIVERY_MS,
): Promise<CaptionAudioOutcome> {
	const t0 = Date.now();
	const source = msg.studioSource ?? '';
	let fromChunk = msg.fromChunk ?? 0;
	let durationSeconds = msg.durationSeconds;
	const more = (): CaptionAudioOutcome => ({ outcome: 'more', fromChunk, ...(durationSeconds ? { durationSeconds } : {}), source });
	try {
		for (;;) {
			const { ok, status, body } = await extract({ fromChunk, chunks: CAPTION_AUDIO_WINDOW_CHUNKS, ...(durationSeconds ? { durationSeconds } : {}) });
			if (status === 409) return { outcome: 'busy', source };
			const step = captionAudioStep(body, fromChunk, msg.out);
			if (!ok || !step) throw Object.assign(new Error(body.error || `audio HTTP ${status}`), { fatal: !!body.fatal });
			if (step.last) {
				await report({ ok: true, manifestKey: step.manifestKey, source });
				return { outcome: 'ready', source };
			}
			fromChunk = step.nextChunk;
			durationSeconds = step.durationSeconds ?? durationSeconds;
			if (Date.now() - t0 >= deliveryMs) return more();
		}
	} catch (error) {
		const fatal = !!(error as { fatal?: boolean })?.fatal;
		if (fatal || fromChunk <= (msg.fromChunk ?? 0)) return { outcome: 'failed', error: errorText(error).slice(0, 300), fatal, source };
		log.warn('[Captions] Caption audio window failed after progress; sending the job on from it', { jobId: msg.jobId, fromChunk, error: errorText(error).slice(0, 300) });
		return more();
	}
}

/** The message that sends a job on from `fromChunk` (a new message: its own retries). `source`: what was read so far. */
export function captionAudioContinuation(job: CaptionAudioJobMessage, fromChunk: number, durationSeconds: number | undefined, source: string | undefined, now = new Date()): CaptionAudioJobMessage {
	return { kind: 'caption_audio', jobId: job.jobId, ...(job.run === undefined ? {} : { run: job.run }), videoId: job.videoId, out: job.out, queuedAt: now.toISOString(), fromChunk, ...(durationSeconds ? { durationSeconds } : {}), ...(source ? { studioSource: source } : {}) };
}

/**
 * A caption job's audio (AUN-CAPTIONS §5.2): Transcoder.extractCaptionAudio on the DO
 * `captions:<videoId>`. A long video's delivery ends with `more`: the job is sent on from the next
 * chunk as a new message (its own retries), so any length is extracted. When it gives up, api-videos
 * fails the job (minutes refunded, admin flagged).
 */
export async function handleCaptionAudioJob(msg: Message<CaptionAudioJobMessage>, env: Env): Promise<void> {
	const job = msg.body;
	if (!(await captionAudioWanted(env, job))) {
		msg.ack();
		return;
	}
	let result: CaptionAudioOutcome;
	try {
		result = await env.TRANSCODER.get(env.TRANSCODER.idFromName(`captions:${job.videoId}`)).extractCaptionAudio(job);
	} catch (error) {
		// Nothing was read, so nothing of the wrong media either
		result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false, source: job.studioSource ?? '' };
	}
	if (result.outcome === 'more') {
		try {
			if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE binding missing');
			await env.TRANSCODE_QUEUE.send(captionAudioContinuation(job, result.fromChunk, result.durationSeconds, result.source));
			msg.ack();
		} catch (error) {
			// The chunks written so far stay; the retry redoes this delivery's windows
			log.warn('[MediaQueue] Could not send the caption audio on; retrying', { jobId: job.jobId, error: errorText(error) });
			msg.retry({ delaySeconds: 60 });
		}
		return;
	}
	const action = liveReviewQueueAction(result, msg.attempts);
	if (!action.ack) {
		if (result.outcome === 'failed') log.warn('[MediaQueue] Caption audio failed; retrying', { jobId: job.jobId, videoId: job.videoId, fromChunk: job.fromChunk ?? 0, attempts: msg.attempts, error: result.error });
		msg.retry({ delaySeconds: action.delaySeconds });
		return;
	}
	if (action.giveUp && result.outcome === 'failed') {
		log.error('[MediaQueue] Caption audio gave up', { jobId: job.jobId, videoId: job.videoId, fromChunk: job.fromChunk ?? 0, attempts: msg.attempts, error: result.error });
		try {
			await reportCaptionAudio(env, job, { ok: false, error: result.error ?? 'extraction failed', retryable: !result.fatal, ...(result.source === undefined ? {} : { source: result.source }) });
		} catch (error) {
			// api-videos unreachable: keep the message so the job does not hang
			log.warn('[MediaQueue] Could not report the caption audio failure; retrying', { jobId: job.jobId, error: errorText(error) });
			msg.retry({ delaySeconds: 300 });
			return;
		}
	}
	msg.ack();
}
