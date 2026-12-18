'use server';

/**
 * Captions jobs (Operations › Captions jobs; admin-api /api/content/captions/jobs): transcription and
 * translation jobs by state, today's caption spend against the day's share of the monthly budget,
 * and Retry, Cancel and Cancel duplicates (admin-api checks creators:manage and audits each one).
 */
import type { AdminCaptionJobFilter, AdminCaptionJobsPage, CaptionJob } from '@al-ummah/shared-types';
import type { ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';

const BASE = '/api/content/captions/jobs';

export type CaptionJobsView = AdminCaptionJobsPage & { spentTodayUsd: number | null; chargedTodayUsd: number | null };

export async function listCaptionJobs(query: { filter: AdminCaptionJobFilter; cursor?: string; limit?: number }): Promise<CaptionJobsView> {
  const search = new URLSearchParams({ filter: query.filter, limit: String(query.limit ?? 50) });
  if (query.cursor) search.set('cursor', query.cursor);
  return fetchAdmin<CaptionJobsView>(`${BASE}?${search.toString()}`);
}

export async function cancelCaptionJob(id: string): Promise<ActionResult<{ job: CaptionJob }>> {
  return toResult(() => fetchAdmin<{ job: CaptionJob }>(`${BASE}/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
}

export async function retryCaptionJob(id: string): Promise<ActionResult<{ job: CaptionJob }>> {
  return toResult(() => fetchAdmin<{ job: CaptionJob }>(`${BASE}/${encodeURIComponent(id)}/retry`, { method: 'POST' }));
}

export async function cancelDuplicateCaptionJobs(): Promise<ActionResult<{ cancelled: number; skipped: number; remaining: number }>> {
  return toResult(() => fetchAdmin<{ cancelled: number; skipped: number; remaining: number }>(`${BASE}/cancel-duplicates`, { method: 'POST' }));
}
