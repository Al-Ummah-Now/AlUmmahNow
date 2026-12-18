/**
 * Retry processing of selected videos (Media pipeline › Processing, the Videos list's repair bar). api-videos decides
 * each video's path (R2 transcode again, Bunny check again, or why it cannot) and answers one outcome per video;
 * admin-api checks the permission and writes the audit. Sent 100 ids at a time (admin-api's limit). Its summary
 * line is retrySummary (lib/processing-status).
 */
import type { ProcessingRetryResult } from '@al-ummah/shared-types';
import { retryProcessing } from '@/lib/api/admin';
import type { ActionResult } from '@/lib/api/errors';

const IDS_PER_CALL = 100;

export async function retryFailed(ids: readonly string[]): Promise<ActionResult<{ results: ProcessingRetryResult[] }>> {
  const results: ProcessingRetryResult[] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_CALL) {
    const answer = await retryProcessing(ids.slice(i, i + IDS_PER_CALL));
    if (!answer.ok) return answer;
    results.push(...(answer.data?.results ?? []));
  }
  return { ok: true, data: { results } };
}
