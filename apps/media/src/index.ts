import { studioRenderJobSchema, studioSourceChoice } from '@al-ummah/shared-types';
import { handleStudioRender } from './studio-render';
import { handleAudioProfileJob } from './audio-profile';
/**
 * al-ummah-now-media[-env]: R2 video delivery beside Bunny (epic #687,
 * docs/media-delivery/R2-DELIVERY-PLAN.md).
 *
 * - queue  al-ummah-now-transcode[-env]: one FFmpeg container per video (Transcoder); also
 *          remux-only jobs (kind 'mp4', the public MP4 backfill #1182) and the audio-track jobs
 *          (kinds 'audio_track', 'audio_package', 'audio_probe'; wiki AUN-MULTI-AUDIO), caption audio
 *          ('caption_audio'), Studio exports ('studio_export', also reframed Shorts) and the Shorts
 *          suggestions' audio profile ('audio_profile', audio-profile.ts; AUN-SHORTS-SUGGEST)
 * - fetch  media.<env>.alummahnow.net/priv/*: token-checked private renditions (edge.ts)
 * - fetch  /internal/jobs/:videoId[/cancel|/retry-now] (X-API-Key): the job as the container sees it,
 *          and the admin's Cancel / Retry now (handleInternalJob)
 */
import { isThumbnailChoicesJob, type ThumbnailChoicesJob } from '@al-ummah/shared-types';
import { activeThumbnailChoicesJob, reportThumbnailChoices } from './videos-api';
import type { AudioPackageJobMessage, AudioProbeJobMessage, AudioProfileJobMessage, AudioTrackJobMessage, CaptionAudioJobMessage, LiveReviewJobMessage, Mp4JobMessage, TranscodeJobMessage } from '@al-ummah/shared-types';
import { isAudioPackageJobMessage, isAudioProbeJobMessage, isAudioProfileJobMessage, isAudioTrackJobMessage, isCaptionAudioJobMessage, isLiveReviewJobMessage, isMediaRev, isMediaVideoId, SOURCE_SHA256, isMp4JobMessage, isPrebuiltRef, isJobMaxDuration } from '@al-ummah/shared-types';
import { liveReviewQueueAction, mp4QueueAction, startFailureReason, startRetry } from './jobs';
import { reportAudioPackage, reportAudioProbe, reportAudioTrack, reportCaptionAudio, reportEvent, reportLiveReviewMedia, reportMp4Event } from './videos-api';
import { audioQueueAction } from './audio';
import { handleDownload, handlePrivate } from './edge';
import { errorText, hasInternalKey, log, type Env } from './env';
import { withTenancy } from '@al-ummah/tenancy/worker';
import { withNoIndex } from './crawlers';
import { handleInternalJob } from './internal-jobs';
import { gateTranscode } from './dispatch';
import type { CaptionAudioOutcome, Mp4Outcome } from './transcoder';
import { captionAudioContinuation } from './caption-audio';

export { ContainerProxy } from '@cloudflare/containers';
export { Transcoder } from './transcoder';
export { TranscodeSlots } from './slots';

function isJob(body: unknown): body is TranscodeJobMessage {
	const b = body as Partial<TranscodeJobMessage> | null;
	return (
		!!b &&
		b.kind === 'transcode' &&
		typeof b.videoId === 'string' &&
		isMediaVideoId(b.videoId) &&
		typeof b.rev === 'string' &&
		isMediaRev(b.rev) &&
		typeof b.jobId === 'string' &&
		(b.access === 'pub' || b.access === 'priv') &&
		(b.prebuilt === undefined || isPrebuiltRef(b.prebuilt)) &&
		(b.studioSource === undefined || studioSourceChoice.safeParse(b.studioSource).success) &&
		(b.sha256 === undefined || (typeof b.sha256 === 'string' && SOURCE_SHA256.test(b.sha256))) &&
		(b.maxDurationSeconds === undefined || isJobMaxDuration(b.maxDurationSeconds))
	);
}

/** Under /priv/ because that is the only path routed to this Worker; it is not a rendition. */
export const SELFTEST_PATH = '/priv/_selftest';

async function handleSelfTest(env: Env): Promise<Response> {
	// Real starts are limited per deployed Worker version (selfTestDue), so callers cannot force a stream of them
	const version = env.CF_VERSION_METADATA?.id;
	try {
		const result = await env.TRANSCODER.get(env.TRANSCODER.idFromName('selftest')).selfTest(version);
		return Response.json(result, { status: result.ok ? 200 : 503, headers: { 'cache-control': 'no-store' } });
	} catch (error) {
		log.error('[MediaSelfTest] Self-test failed', { error: errorText(error) });
		return Response.json({ ok: false, startMs: 0, at: new Date().toISOString(), error: 'self-test unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
	}
}

async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	// Release smoke: one real container start (limited per version in the DO; the answer is ok, timing and a plain reason)
	if (url.pathname === SELFTEST_PATH && request.method === 'GET') return handleSelfTest(env);
	if (url.pathname.startsWith('/priv/')) return handlePrivate(request, env, ctx);
	if (url.pathname.startsWith('/dl/')) return handleDownload(request, env);
	if (url.pathname === '/health') return Response.json({ ok: true });
	const duplicateId = /^\/internal\/duplicate-frames\/([A-Za-z0-9-]{8,64})$/.exec(url.pathname)?.[1];
	if (duplicateId && request.method === 'POST') {
		if (!(await hasInternalKey(request, env.INTERNAL_API_KEY))) return new Response('Unauthorized', { status: 401 });
		const input = await request.json<{
			durationSeconds?: number; rendition?: { access: 'pub' | 'priv'; rev: string; rung: string };
		}>().catch(() => null);
		if (!input?.durationSeconds || !Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0 ||
			(input.rendition && (!isMediaRev(input.rendition.rev) || !['pub', 'priv'].includes(input.rendition.access) ||
				!/^(?:240|360|480|540|720|1080|1440|2160)p$/.test(input.rendition.rung)))) {
			return Response.json({ error: 'bad job' }, { status: 400 });
		}
		const stub = env.TRANSCODER.get(env.TRANSCODER.idFromName('duplicates:' + duplicateId));
		return stub.duplicateFrames(duplicateId, input.durationSeconds, input.rendition);
	}
	const m = /^\/internal\/jobs\/([^/]+)(?:\/(cancel|retry-now))?$/.exec(url.pathname);
	if (m) return handleInternalJob(request, env, decodeURIComponent(m[1]!), m[2] as 'cancel' | 'retry-now' | undefined);
	return new Response('Not found', { status: 404 });
}

async function handleThumbnailChoices(msg: Message<ThumbnailChoicesJob>, env: Env): Promise<void> {
	try {
		const job = await activeThumbnailChoicesJob(env, msg.body);
		if (job) {
			const stub = env.TRANSCODER.get(env.TRANSCODER.idFromName(`choices:${job.jobId}`));
			const result = await stub.extractThumbnailChoices(job);
			if (result.outcome === 'busy') throw new Error('Thumbnail choices container is busy');
			if (result.outcome === 'failed') throw new Error(result.error);
			await reportThumbnailChoices(env, { job, files: result.files });
		}
		msg.ack();
	} catch (error) {
		const reason = errorText(error).slice(0, 300);
		log.warn('[MediaQueue] Thumbnail choices job failed', { videoId: msg.body.videoId, jobId: msg.body.jobId, attempts: msg.attempts, error: reason });
		// The ninth delivery is the last one (max_retries: 8). Flag it for the
		// admin, then let the queue retain the original message in its DLQ.
		if (msg.attempts >= 9) {
			await reportThumbnailChoices(env, { job: msg.body, error: reason }).catch((error) => {
				log.error('[MediaQueue] Could not report thumbnail choices failure', { videoId: msg.body.videoId, error: errorText(error) });
			});
		}
		msg.retry({ delaySeconds: Math.min(300, 15 * 2 ** Math.min(msg.attempts, 5)) });
	}
}

/** A remux-only job: the progressive MP4 of a ready rendition (Transcoder.remuxMp4). */
async function handleMp4Job(msg: Message<Mp4JobMessage>, env: Env): Promise<void> {
	const job = msg.body;
	let result: Mp4Outcome;
	try {
		result = await env.TRANSCODER.get(env.TRANSCODER.idFromName(job.videoId)).remuxMp4(job);
	} catch (error) {
		result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false };
	}
	const action = mp4QueueAction(result, msg.attempts);
	if (!action.ack) {
		if (result.outcome === 'failed') log.warn('[MediaQueue] MP4 remux failed; retrying', { videoId: job.videoId, jobId: job.jobId, attempts: msg.attempts, error: result.error });
		msg.retry({ delaySeconds: action.delaySeconds });
		return;
	}
	if (action.giveUp && result.outcome === 'failed') {
		log.error('[MediaQueue] MP4 remux gave up', { videoId: job.videoId, jobId: job.jobId, attempts: msg.attempts, error: result.error });
		await reportMp4Event(env, { videoId: job.videoId, jobId: job.jobId, rev: job.rev, access: job.access, type: 'failed', at: new Date().toISOString(), error: result.error }).catch((error) =>
			log.warn('[MediaQueue] Could not report the MP4 failure', { videoId: job.videoId, error: errorText(error) }),
		);
	}
	msg.ack();
}

/**
 * A caption job's audio (AUN-CAPTIONS §5.2): Transcoder.extractCaptionAudio on the DO
 * `captions:<videoId>`. A long video's delivery ends with `more`: the job is sent on from the next
 * chunk as a new message (its own retries), so any length is extracted. When it gives up, api-videos
 * fails the job (minutes refunded, admin flagged).
 */
async function handleCaptionAudioJob(msg: Message<CaptionAudioJobMessage>, env: Env): Promise<void> {
	const job = msg.body;
	let result: CaptionAudioOutcome;
	try {
		result = await env.TRANSCODER.get(env.TRANSCODER.idFromName(`captions:${job.videoId}`)).extractCaptionAudio(job);
	} catch (error) {
		result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false };
	}
	if (result.outcome === 'more') {
		try {
			if (!env.TRANSCODE_QUEUE) throw new Error('TRANSCODE_QUEUE binding missing');
			await env.TRANSCODE_QUEUE.send(captionAudioContinuation(job, result.fromChunk, result.durationSeconds));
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
			await reportCaptionAudio(env, job.jobId, { ok: false, error: result.error ?? 'extraction failed', retryable: !result.fatal });
		} catch (error) {
			// api-videos unreachable: keep the message so the job does not hang
			log.warn('[MediaQueue] Could not report the caption audio failure; retrying', { jobId: job.jobId, error: errorText(error) });
			msg.retry({ delaySeconds: 300 });
			return;
		}
	}
	msg.ack();
}

/**
 * A live recording's review media (VR9): Transcoder.extractLiveReview on the DO `live:<streamId>`.
 * When it gives up, api-videos is told so the check still runs on the title and thumbnail.
 */
async function handleLiveReviewJob(msg: Message<LiveReviewJobMessage>, env: Env): Promise<void> {
	const job = msg.body;
	let result: Mp4Outcome;
	try {
		result = await env.TRANSCODER.get(env.TRANSCODER.idFromName(`live:${job.streamId}`)).extractLiveReview(job);
	} catch (error) {
		result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false };
	}
	const action = liveReviewQueueAction(result, msg.attempts);
	if (!action.ack) {
		if (result.outcome === 'failed') log.warn('[MediaQueue] Live review extraction failed; retrying', { streamId: job.streamId, attempts: msg.attempts, error: result.error });
		msg.retry({ delaySeconds: action.delaySeconds });
		return;
	}
	if (action.giveUp && result.outcome === 'failed') {
		log.error('[MediaQueue] Live review extraction gave up; checking without frames', { streamId: job.streamId, attempts: msg.attempts, error: result.error });
		try {
			await reportLiveReviewMedia(env, job.streamId, { reviewId: job.reviewId, error: result.error ?? 'extraction failed' });
		} catch (error) {
			// api-videos unreachable: keep the message so the partial check is not lost
			log.warn('[MediaQueue] Could not report the live review failure; retrying', { streamId: job.streamId, error: errorText(error) });
			msg.retry({ delaySeconds: 300 });
			return;
		}
	}
	msg.ack();
}

/**
 * A transcode job: once it has a slot (gateTranscode), start it on its video's Transcoder. A start that fails (container start failed,
 * capacity full) comes back after a short delay (startRetry); the last delivery reports the job
 * failed to api-videos, which marks it and raises the Errors page item (Transcode again), instead
 * of the message falling silently into the DLQ.
 */
export async function handleTranscodeStart(msg: Message<TranscodeJobMessage>, env: Env): Promise<void> {
	const job = msg.body;
	// The admin's max concurrent transcodes: no free slot, the job waits its turn (dispatch.ts)
	if (!(await gateTranscode(msg, env))) return;
	let startError: string | null = null;
	try {
		const started = await env.TRANSCODER.get(env.TRANSCODER.idFromName(job.videoId)).startJob(job);
		if (typeof started === 'object' && started.outcome === 'failed') {
			startError = started.error;
		} else {
			msg.ack();
			return;
		}
	} catch (error) {
		startError = errorText(error).slice(0, 300);
	}
	const text = startError.slice(0, 300);
	const reason = startFailureReason(text);
	const next = startRetry(msg.attempts);
	// The admin's troubleshooting panel: delivery n of max, the next try and why (never fails the consumer)
	try {
		await env.TRANSCODER.get(env.TRANSCODER.idFromName(job.videoId)).noteStartFailure(job.jobId, text, msg.attempts);
	} catch (noteError) {
		log.warn('[MediaQueue] Could not note the failed start', { videoId: job.videoId, error: errorText(noteError) });
	}
	if (!next.giveUp) {
		log.warn('[MediaQueue] Could not start job; retrying', { videoId: job.videoId, jobId: job.jobId, attempts: msg.attempts, delaySeconds: next.delaySeconds, reason, error: text });
		msg.retry({ delaySeconds: next.delaySeconds });
		return;
	}
	log.error('[MediaQueue] Job never started; giving up', { videoId: job.videoId, jobId: job.jobId, attempts: msg.attempts, reason, error: text });
	const at = new Date().toISOString();
	try {
		await reportEvent(env, {
			videoId: job.videoId,
			jobId: job.jobId,
			type: 'failed',
			at,
			attempt: 0,
			final: true,
			error: `${reason}: ${text}`,
			instanceType: env.TRANSCODER_INSTANCE ?? 'standard-4',
			failure: { stage: 'start', error: `${reason}: ${text}`, attempt: 0, elapsedMs: 0, at, stopReason: `never started after ${msg.attempts} deliveries` },
		});
	} catch (reportError) {
		// api-videos unreachable: let the queue keep it (DLQ after max_retries); the sweep re-queues it
		log.warn('[MediaQueue] Could not report the job that never started', { videoId: job.videoId, error: errorText(reportError) });
		msg.retry({ delaySeconds: 300 });
		return;
	}
	msg.ack();
}

/**
 * The audio-track jobs (AUN-MULTI-AUDIO): normalise a track or list the source's streams on the DO
 * `audio:<videoId>`, write the package on the video's own DO. When one gives up, api-videos marks
 * the track or package failed and flags the admin (Errors page, Retry).
 */
async function handleAudioJob(
	msg: Message<AudioTrackJobMessage | AudioPackageJobMessage | AudioProbeJobMessage>,
	env: Env,
): Promise<void> {
	const job = msg.body;
	const stub = env.TRANSCODER.get(env.TRANSCODER.idFromName(job.kind === 'audio_package' ? job.videoId : `audio:${job.videoId}`));
	let result: Mp4Outcome;
	try {
		result = job.kind === 'audio_track' ? await stub.prepareAudioTrack(job) : job.kind === 'audio_package' ? await stub.packageAudio(job) : await stub.probeAudio(job);
	} catch (error) {
		result = { outcome: 'failed', error: errorText(error).slice(0, 300), fatal: false };
	}
	const action = audioQueueAction(result, msg.attempts);
	if (!action.ack) {
		if (result.outcome === 'failed') {
			log.warn('[MediaQueue] Audio job failed; retrying', { kind: job.kind, videoId: job.videoId, jobId: job.jobId, attempts: msg.attempts, error: result.error });
			const report = { jobId: job.jobId, ok: 'retrying' as const, attempt: msg.attempts, error: result.error.slice(0, 300) };
			try {
				if (job.kind === 'audio_track') await reportAudioTrack(env, job.videoId, job.trackId, report);
				else if (job.kind === 'audio_package') await reportAudioPackage(env, job.videoId, { ...report, rev: job.rev, access: job.access });
			} catch (error) {
				log.warn('[MediaQueue] Could not report the audio retry', { jobId: job.jobId, error: errorText(error) });
			}
		}
		msg.retry({ delaySeconds: action.delaySeconds });
		return;
	}
	if (action.giveUp) {
		const error = result.outcome === 'failed' ? result.error : 'the container stayed busy';
		const retryable = !(result.outcome === 'failed' && result.fatal);
		log.error('[MediaQueue] Audio job gave up', { kind: job.kind, videoId: job.videoId, jobId: job.jobId, attempts: msg.attempts, error });
		try {
			if (job.kind === 'audio_track') await reportAudioTrack(env, job.videoId, job.trackId, { jobId: job.jobId, ok: false, error, retryable });
			else if (job.kind === 'audio_package') await reportAudioPackage(env, job.videoId, { jobId: job.jobId, rev: job.rev, access: job.access, ok: false, error, retryable });
			else await reportAudioProbe(env, job.videoId, { jobId: job.jobId, ok: false, error });
		} catch (reportError) {
			// api-videos unreachable: keep the message so the track does not hang in "processing"
			log.warn('[MediaQueue] Could not report the audio failure; retrying', { kind: job.kind, videoId: job.videoId, error: errorText(reportError) });
			msg.retry({ delaySeconds: 300 });
			return;
		}
	}
	msg.ack();
}

export default withTenancy({
	// Private media and internal routes are never for search engines (crawlers.ts)
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return withNoIndex(await handleFetch(request, env, ctx));
	},

	async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
		for (const msg of batch.messages) {
			if (isAudioTrackJobMessage(msg.body) || isAudioPackageJobMessage(msg.body) || isAudioProbeJobMessage(msg.body)) {
				await handleAudioJob(msg as Message<AudioTrackJobMessage | AudioPackageJobMessage | AudioProbeJobMessage>, env);
				continue;
			}
			if (isCaptionAudioJobMessage(msg.body)) {
				await handleCaptionAudioJob(msg as Message<CaptionAudioJobMessage>, env);
				continue;
			}
			if (isAudioProfileJobMessage(msg.body)) {
				await handleAudioProfileJob(msg as Message<AudioProfileJobMessage>, env);
				continue;
			}
			if (isLiveReviewJobMessage(msg.body)) {
				await handleLiveReviewJob(msg as Message<LiveReviewJobMessage>, env);
				continue;
			}
			if (isThumbnailChoicesJob(msg.body)) {
				await handleThumbnailChoices(msg as Message<ThumbnailChoicesJob>, env);
				continue;
			}
			if (isMp4JobMessage(msg.body)) {
				await handleMp4Job(msg as Message<Mp4JobMessage>, env);
				continue;
			}
			if (studioRenderJobSchema.safeParse(msg.body).success) {
				await handleStudioRender(msg as Message<import('@al-ummah/shared-types').StudioRenderJob>, env, ctx);
				continue;
			}
			if (!isJob(msg.body)) {
				log.error('[MediaQueue] Malformed message dropped', { body: msg.body as Record<string, unknown> });
				msg.ack();
				continue;
			}
			await handleTranscodeStart(msg as Message<TranscodeJobMessage>, env);
		}
	},
} satisfies ExportedHandler<Env>);
