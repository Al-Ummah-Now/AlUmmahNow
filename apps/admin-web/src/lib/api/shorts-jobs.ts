'use server';

/**
 * Shorts jobs (Operations › Shorts jobs; admin-api /api/content/shorts): Short suggestion runs and
 * Shorts exports with the range's numbers, the lists, a job's detail with its current attempt's log,
 * its full log history, and Retry / Cancel (admin-api checks creators:manage and audits each one).
 * Wiki AUN-SHORTS-SUGGEST and AUN-SHORTS-EXTRACT.
 */
import type {
  AdminShortsJob,
  AdminShortsJobDetail,
  AdminShortsJobKind,
  AdminShortsJobState,
  AdminShortsJobsPage,
  AdminShortsJobsSummary,
  ShortsJobLogEntry,
} from '@al-ummah/shared-types';
import type { ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';

const BASE = '/api/content/shorts';

/** The URL segment of a kind: suggestion runs are /runs, exports /extracts. */
const segment = (kind: AdminShortsJobKind) => (kind === 'suggest' ? 'runs' : 'extracts');
const jobPath = (kind: AdminShortsJobKind, id: string) => `${BASE}/${segment(kind)}/${encodeURIComponent(id)}`;

export interface ShortsRangeQuery {
  /** First and last UTC day, YYYY-MM-DD */
  from: string;
  to: string;
}

export async function getShortsJobsSummary(range: ShortsRangeQuery): Promise<AdminShortsJobsSummary> {
  return fetchAdmin<AdminShortsJobsSummary>(`${BASE}/summary?${new URLSearchParams({ from: range.from, to: range.to }).toString()}`);
}

export async function listShortsJobs(query: ShortsRangeQuery & { kind: AdminShortsJobKind; state: AdminShortsJobState; channel?: string; cursor?: string; limit?: number }): Promise<AdminShortsJobsPage> {
  const search = new URLSearchParams({ from: query.from, to: query.to, kind: query.kind, state: query.state, limit: String(query.limit ?? 50) });
  if (query.channel) search.set('channel', query.channel);
  if (query.cursor) search.set('cursor', query.cursor);
  return fetchAdmin<AdminShortsJobsPage>(`${BASE}/jobs?${search.toString()}`);
}

export async function getShortsJob(kind: AdminShortsJobKind, id: string): Promise<AdminShortsJobDetail> {
  return fetchAdmin<AdminShortsJobDetail>(jobPath(kind, id));
}

/** Every kept log line of a job, every round (the "Earlier attempts" dialog). */
export async function getShortsJobLog(kind: AdminShortsJobKind, id: string): Promise<ActionResult<{ lines: ShortsJobLogEntry[] }>> {
  return toResult(() => fetchAdmin<{ lines: ShortsJobLogEntry[] }>(`${jobPath(kind, id)}/log`));
}

/** Retry a failed job: `already_running` when it is running again already (a second click queues nothing). */
export async function retryShortsJob(kind: AdminShortsJobKind, id: string): Promise<ActionResult<{ state: 'retried' | 'already_running'; job: AdminShortsJob }>> {
  return toResult(() => fetchAdmin<{ state: 'retried' | 'already_running'; job: AdminShortsJob }>(`${jobPath(kind, id)}/retry`, { method: 'POST' }));
}

export async function cancelShortsJob(kind: AdminShortsJobKind, id: string): Promise<ActionResult<{ job: AdminShortsJob }>> {
  return toResult(() => fetchAdmin<{ job: AdminShortsJob }>(`${jobPath(kind, id)}/cancel`, { method: 'POST' }));
}
