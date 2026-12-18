/**
 * A caption job's spend so far (admin Captions jobs view): after each step settles its budget,
 * the processor sends the step's real cost to api-videos, which adds it to `caption_jobs.cost_usd`
 * (`POST /internal/captions/jobs/:jobId/cost`). Bookkeeping only: it never throws, so a lost
 * report never stops or retries the job.
 */
import type { Logger } from '@al-ummah/logger';
import type { ErrorReporterEnv } from '@al-ummah/shared-types';
import { usdFor } from '../moderation/pricing';

export interface CostReportEnv {
  INTERNAL_API_KEY?: ErrorReporterEnv['INTERNAL_API_KEY'];
  VIDEOS?: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
}

export async function reportJobCost(env: CostReportEnv, jobId: string, neurons: number, logger: Pick<Logger, 'debug'>): Promise<void> {
  const costUsd = usdFor(neurons);
  if (!(costUsd > 0) || !env.VIDEOS) return;
  try {
    const v = env.INTERNAL_API_KEY as string | { get(): Promise<string> } | undefined;
    const key = typeof v === 'string' ? v : ((await v?.get()) ?? '');
    const res = await env.VIDEOS.fetch(`https://videos.internal/internal/captions/jobs/${encodeURIComponent(jobId)}/cost`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ costUsd }),
    });
    if (!res.ok) logger.debug('[Captions] Job cost not recorded', { jobId, status: res.status });
  } catch (error) {
    logger.debug('[Captions] Job cost not recorded', { jobId, error: error instanceof Error ? error.message : String(error) });
  }
}
