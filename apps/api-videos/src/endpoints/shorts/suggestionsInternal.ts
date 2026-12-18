/**
 * Internal Shorts endpoints (X-API-Key = INTERNAL_API_KEY; the `/internal/*` guard in index.ts).
 * Not part of the public contract.
 *
 *   POST /internal/shorts/jobs/:jobId/audio-profile   the media worker's audio profile report
 *        (AudioProfileReport; the job id is the suggestion run's id): the run's analysis is queued,
 *        on subtitles alone when the profile failed. 404 when the run is gone.
 *   POST /internal/shorts/runs/retry       { runId } the admin Errors page's Retry of a run that gave up
 *        (free of charge, a new round of the same run); 404 when there is nothing left to retry
 *        (the run or the video is gone, a newer run replaced it), so the item is dismissed.
 *   POST /internal/shorts/extracts/retry   { extractId } the Errors page's Retry of a Short export that
 *        failed (the creator's own allowance applies); 404 when the export or its video is gone.
 */
import { z } from 'zod';
import { Hono } from 'hono';
import type { AudioProfileReport, VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../../lib/r2Repo';
import { adminRetryShortSuggestionRun } from '../../lib/shorts/suggestions';
import { ShortExtractError, adminRetryShortExtraction, type ShortExtractAdminEnv } from '../../lib/studio/shorts';
import { apiError } from '../../lib/api-error';
import { logger } from '../../lib/logger';
import { ShortSuggestionHttpError, onAudioProfileReport, type ShortSuggestionsEnv } from '../../lib/shorts/suggestions';

const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const Report = z.discriminatedUnion('ok', [
	z.object({ ok: z.literal(true), profileKey: z.string().max(300), source: z.enum(['review', 'original']), durationSec: z.number().nonnegative(), ms: z.number().nonnegative().optional() }),
	z.object({ ok: z.literal(false), error: z.string().max(300).default('failed'), retryable: z.boolean().default(false) }),
]);

const RunRetry = z.object({ runId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
const ExtractRetry = z.object({ extractId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) });
/** Nothing left to retry: the Errors page dismisses the item on 404. */
const GONE = new Set(['run_not_found', 'video_gone', 'newer_run', 'extraction_not_found']);

export function createShortsInternalRouter() {
	const app = new Hono<{ Bindings: ShortSuggestionsEnv & ShortExtractAdminEnv & { videos?: R2Bucket } }>();

	app.onError((error, c) => {
		if ((error instanceof ShortSuggestionHttpError || error instanceof ShortExtractError) && GONE.has(error.code)) return apiError(c, 404, error.code);
		if (error instanceof ShortSuggestionHttpError) return apiError(c, error.status as 400, error.code, error.extra);
		if (error instanceof ShortExtractError) return apiError(c, error.status, error.code, error.extra);
		logger.error('[ShortSuggestions] Internal call failed', { path: c.req.path, error: error.message });
		return apiError(c, 500, 'internal_error');
	});

	app.post('/jobs/:jobId/audio-profile', async (c) => {
		const jobId = c.req.param('jobId');
		const parsed = Report.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success || !JOB_ID.test(jobId)) return apiError(c, 400, 'invalid_report');
		const data = parsed.data as { ok: boolean; ms?: number };
		const report = (data.ok ? { ...data, ms: data.ms ?? 0 } : data) as AudioProfileReport;
		const run = await onAudioProfileReport(c.env, jobId, report);
		return c.json({ success: true, result: { status: run ? run.status : 'ignored' } });
	});

	app.post('/runs/retry', async (c) => {
		const parsed = RunRetry.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'invalid_request');
		const videos = c.env.videos ? new R2Repository<VideoObject>(c.env.videos) : null;
		const out = await adminRetryShortSuggestionRun(c.env, parsed.data.runId, async (id) => (videos ? videos.getObject(id) : null), c.req.header('X-Admin-Actor') ?? null);
		logger.info('[ShortSuggestions] Errors page retry', { runId: parsed.data.runId, state: out.state });
		return c.json({ success: true, result: { state: out.state, status: out.run.status } });
	});

	app.post('/extracts/retry', async (c) => {
		const parsed = ExtractRetry.safeParse(await c.req.json().catch(() => null));
		if (!parsed.success) return apiError(c, 400, 'invalid_request');
		const out = await adminRetryShortExtraction(c.env, parsed.data.extractId, c.req.header('X-Admin-Actor') ?? null);
		logger.info('[Studio shorts] Errors page retry', { extractId: parsed.data.extractId, state: out.state });
		return c.json({ success: true, result: { state: out.state, status: out.row.status } });
	});

	return app;
}
