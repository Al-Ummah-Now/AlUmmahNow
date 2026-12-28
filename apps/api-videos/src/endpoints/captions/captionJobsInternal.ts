/**
 * Internal caption-job endpoints (X-API-Key = INTERNAL_API_KEY; the
 * `/internal/*` guard in index.ts). Not part of the public contract.
 *
 *   POST /internal/captions/jobs/:jobId/audio     the media worker extracted the audio (CaptionAudioReport)
 *   POST /internal/captions/jobs/:jobId/progress  the processor's progress { status, done?, total?, language? }; 409 when no longer active
 *   POST /internal/captions/jobs/:jobId/cost      the processor's spend of one step { costUsd }, added to the job
 *                                                 whatever its state (admin Captions jobs view); 404 when gone
 *   POST /internal/captions/jobs/:jobId/finish    { outcome: 'ready', minutesUsed, linesNeedingReview? } | { outcome: 'failed', error }
 *   POST /internal/captions/auto                  { videoId, step, sourceLanguage? } Retry of an automatic transcription
 *                                                 or translation that could not start (lib/captions/auto.ts)
 *   POST /internal/captions/jobs/retry            { jobId } the admin Errors page's Retry (free of charge);
 *                                                 404 when the video is gone or a newer job of it runs
 *   POST /internal/captions/metadata-translations { videoId, lang, sourceHash, title, description, provider, model }
 *                                                 the processor's viewer-side title translation (§5.9); 409 when the
 *                                                 video changed meanwhile, 404 when it is gone or no longer public
 */
import { z } from 'zod';
import { RecordId, SubtitleLanguage } from '../../validation/identifiers';
import { Hono } from 'hono';
import { CAPTION_JOB_ERRORS, captionWorkPrefix, type VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../../lib/r2Repo';
import { CaptionJobHttpError, adoptDetectedLanguage, finishJob, onAudioReport, onCost, onProgress, readJob, readRow, refuseOlderRun, retryJob, type CaptionJobsEnv } from '../../lib/captions/jobs';
import { logger } from '../../lib/logger';
import { autoTranscribe, autoTranslate } from '../../lib/captions/auto';
import { apiError } from '../../lib/api-error';
import { isVideoPubliclyVisible } from '../../lib/visibility';
import { saveViewerTranslation, TranslateHttpError } from '../../lib/translate/inline';

type Env = CaptionJobsEnv & { videos: R2Bucket };
type Ctx = { waitUntil(promise: Promise<unknown>): void } | undefined;

const ctxOf = (c: { executionCtx: Ctx }): Ctx => {
	try {
		return c.executionCtx;
	} catch {
		return undefined;
	}
};

const Retry = z.object({ jobId: RecordId });
const AutoRetry = z.object({ videoId: RecordId, step: z.enum(['transcribe', 'translate']), sourceLanguage: SubtitleLanguage.optional() });
const Metadata = z.object({
	videoId: RecordId, lang: SubtitleLanguage, sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
	title: z.string().min(1).max(20_000), description: z.string().max(20_000).nullish(),
	provider: z.string().min(1).max(128).optional(), model: z.string().min(1).max(256).optional(),
});
/** The media it really read ('' = as uploaded); a media worker from before the kids check does not say */
const source = z.string().max(64).optional();
/** Which run of the job reports (its message's `run`); absent from an older worker */
const run = z.number().int().positive().optional();
const Audio = z.discriminatedUnion('ok', [
	z.object({ ok: z.literal(true), manifestKey: z.string().max(512), source, run }),
	z.object({ ok: z.literal(false), error: z.string().max(300).default('failed'), retryable: z.boolean().default(false), source, run }),
]);
const Progress = z.object({
	/** `extracting`: the media worker has the job in hand */
	status: z.enum(['extracting', 'waiting_budget', 'transcribing', 'translating', 'postprocessing']),
	done: z.number().int().nonnegative().optional(), total: z.number().int().nonnegative().optional(),
	/** Automatic transcription with auto-detect: the language Whisper heard on the first chunk */
	language: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/).optional(),
	run,
});
/** One step's spend: a few cents at most; the ceiling only refuses nonsense. */
const Cost = z.object({ costUsd: z.number().nonnegative().max(100) });
const Finish = z.discriminatedUnion('outcome', [
	z.object({ outcome: z.literal('ready'), minutesUsed: z.number().int().nonnegative(), linesNeedingReview: z.number().int().nonnegative().optional(), run }),
	z.object({ outcome: z.literal('failed'), error: z.enum(CAPTION_JOB_ERRORS).default('failed'), run }),
]);

export function createCaptionJobsInternalRouter() {
	const app = new Hono<{ Bindings: Env }>();

	app.onError((error, c) => {
		if (error instanceof CaptionJobHttpError) return c.json({ success: false, error: error.code }, error.status as 400);
		logger.error('[CaptionJobs] Internal call failed', { path: c.req.path, error: error.message });
		return c.json({ success: false, error: 'internal_error' }, 500);
	});

	const video = (env: Env, videoId: string) => new R2Repository<VideoObject>(env.videos).getObject(videoId);

	app.post('/jobs/retry', async (c) => {
		const parsed = Retry.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ success: false, error: 'jobId is required' }, 400);
		const { jobId } = parsed.data;
		const job = await readJob(c.env, jobId);
		if (!job) return c.json({ success: false, error: 'No such caption job' }, 404);
		try {
			const retried = await retryJob(c.env, jobId, await video(c.env, job.videoId));
			return c.json({ success: true, result: { status: retried.status } });
		} catch (error) {
			// Nothing left to retry (the Errors page dismisses the item on 404)
			if (error instanceof CaptionJobHttpError && ['video_gone', 'newer_job_active'].includes(error.code)) return c.json({ success: false, error: error.code }, 404);
			throw error;
		}
	});

	app.post('/metadata-translations', async (c) => {
		const parsed = Metadata.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return c.json({ success: false, error: 'invalid' }, 400);
		const body = parsed.data;
		const stored = await video(c.env, body.videoId);
		if (!stored || !isVideoPubliclyVisible(stored as never)) return c.json({ success: false, error: 'video_gone' }, 404);
		try {
			await saveViewerTranslation(c.env, stored, {
				lang: body.lang,
				sourceHash: body.sourceHash,
				title: body.title,
				description: body.description ?? null,
				provider: body.provider ?? 'unknown',
				model: body.model ?? 'unknown',
			});
		} catch (error) {
			if (error instanceof TranslateHttpError) return c.json({ success: false, error: error.code }, error.status as 400);
			throw error;
		}
		return c.json({ success: true });
	});

	app.post('/jobs/:jobId/audio', async (c) => {
		const parsed = Audio.safeParse(await c.req.json().catch(() => null));
		const jobId = c.req.param('jobId');
		if (!parsed.success || !RecordId.safeParse(jobId).success ||
			('manifestKey' in parsed.data && parsed.data.manifestKey !== captionWorkPrefix(jobId) + 'manifest.json')) {
			return apiError(c, 400, 'invalid_report', { error: 'invalid_report' });
		}
		const report = parsed.data;
		const job = await readJob(c.env, jobId);
		if (!job) return c.json({ success: false, error: 'job_not_found' }, 404);
		const title = (await video(c.env, job.videoId))?.title;
		const done = await onAudioReport(c.env, job.id, report, title, ctxOf(c as never));
		return c.json({ success: true, result: { status: done.status } });
	});

	app.post('/jobs/:jobId/progress', async (c) => {
		const parsed = Progress.safeParse(await c.req.json().catch(() => null));
		const jobId = c.req.param('jobId');
		if (!parsed.success || !RecordId.safeParse(jobId).success) return c.json({ success: false, error: 'invalid_status' }, 400);
		refuseOlderRun(await readRow(c.env, jobId), parsed.data.run);
		if (parsed.data.language && !(await adoptDetectedLanguage(c.env, jobId, parsed.data.language))) return apiError(c, 409, 'job_not_active');
		const active = await onProgress(c.env, jobId, parsed.data);
		if (!active) return c.json({ success: false, error: 'job_not_active' }, 409);
		return c.json({ success: true });
	});

	app.post('/jobs/:jobId/cost', async (c) => {
		const parsed = Cost.safeParse(await c.req.json().catch(() => null));
		const jobId = c.req.param('jobId');
		if (!parsed.success || !RecordId.safeParse(jobId).success) return apiError(c, 400, 'invalid_cost');
		if (!(await onCost(c.env, jobId, parsed.data.costUsd))) return apiError(c, 404, 'job_not_found');
		return c.json({ success: true });
	});

	app.post('/jobs/:jobId/finish', async (c) => {
		const parsed = Finish.safeParse(await c.req.json().catch(() => null));
		const jobId = c.req.param('jobId');
		if (!parsed.success || !RecordId.safeParse(jobId).success) return c.json({ success: false, error: 'invalid_outcome' }, 400);
		const job = await finishJob(c.env, jobId, parsed.data, ctxOf(c as never), new Date(), parsed.data.run);
		// A machine transcript is ready: the admin's automatic languages are translated (auto.ts; never fails the report)
		// The kids check's transcript is for the check alone
		if (job.kind === 'transcribe' && job.origin !== 'kids_check' && job.status === 'ready' && parsed.data.outcome === 'ready') {
			const v = await video(c.env, job.videoId);
			if (v) await autoTranslate(c.env, v, job.language, ctxOf(c as never), { sourceVersionId: job.versionId });
		}
		return c.json({ success: true, result: { status: job.status } });
	});

	// The Errors page's Retry of an automatic transcription or translation that could not start (auto.ts)
	app.post('/auto', async (c) => {
		const parsed = AutoRetry.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'invalid_request');
		const v = await video(c.env, parsed.data.videoId);
		if (!v) return apiError(c, 404, 'video_not_found');
		try {
			if (parsed.data.step === 'transcribe') return c.json({ success: true, result: { outcome: await autoTranscribe(c.env, v, ctxOf(c as never), { throwOnFailure: true }) } });
			if (!parsed.data.sourceLanguage) return apiError(c, 400, 'invalid_request');
			return c.json({ success: true, result: { started: await autoTranslate(c.env, v, parsed.data.sourceLanguage, ctxOf(c as never), { throwOnFailure: true }) } });
		} catch (error) {
			return apiError(c, 503, 'service_unavailable', { detail: error instanceof Error ? error.message : String(error) });
		}
	});

	return app;
}
