/**
 * A caption job's audio (AUN-CAPTIONS §5.2), for a video of any length: pure helpers of
 * Transcoder.extractCaptionAudio and the queue consumer (index.ts handleCaptionAudioJob).
 *
 * The container extracts one window of chunks per call (container/review.mjs captionAudioWindow).
 * The Durable Object calls again for the next window until the audio ends or the delivery's time
 * is up; then the consumer sends the job on from the next chunk, so no delivery runs longer than a
 * queue consumer may, and a failure redoes one window, never the whole video.
 */
import type { CaptionAudioJobMessage } from '@al-ummah/shared-types';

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

/** The message that sends a job on from `fromChunk` (a new message: its own retries). */
export function captionAudioContinuation(job: CaptionAudioJobMessage, fromChunk: number, durationSeconds: number | undefined, now = new Date()): CaptionAudioJobMessage {
	return { kind: 'caption_audio', jobId: job.jobId, videoId: job.videoId, out: job.out, queuedAt: now.toISOString(), fromChunk, ...(durationSeconds ? { durationSeconds } : {}), ...(job.studioSource ? { studioSource: job.studioSource } : {}) };
}
