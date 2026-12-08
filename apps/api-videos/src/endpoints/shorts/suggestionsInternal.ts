/**
 * Internal Shorts endpoints (X-API-Key = INTERNAL_API_KEY; the `/internal/*` guard in index.ts).
 * Not part of the public contract.
 *
 *   POST /internal/shorts/jobs/:jobId/audio-profile   the media worker's audio profile report
 *        (AudioProfileReport; the job id is the suggestion run's id): the run's analysis is queued,
 *        on subtitles alone when the profile failed. 404 when the run is gone.
 */
import { z } from 'zod';
import { Hono } from 'hono';
import type { AudioProfileReport } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import { logger } from '../../lib/logger';
import { ShortSuggestionHttpError, onAudioProfileReport, type ShortSuggestionsEnv } from '../../lib/shorts/suggestions';

const JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const Report = z.discriminatedUnion('ok', [
	z.object({ ok: z.literal(true), profileKey: z.string().max(300), source: z.enum(['review', 'original']), durationSec: z.number().nonnegative(), ms: z.number().nonnegative().optional() }),
	z.object({ ok: z.literal(false), error: z.string().max(300).default('failed'), retryable: z.boolean().default(false) }),
]);

export function createShortsInternalRouter() {
	const app = new Hono<{ Bindings: ShortSuggestionsEnv }>();

	app.onError((error, c) => {
		if (error instanceof ShortSuggestionHttpError) return apiError(c, error.status as 400, error.code, error.extra);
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

	return app;
}
