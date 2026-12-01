import { test } from '@playwright/test';
import { apiFetch, type WebUser } from './web-session';

/**
 * Owner rule (2026-11-12): a slow third-party encode is not a functional failure of our code.
 * A wait for Bunny may skip with #929 when it times out and the job is still encoding.
 * First-party timeouts and errors propagate to the test.
 */
export async function untilEncoded(what: string, wait: () => Promise<unknown>, stillEncoding: () => Promise<boolean>, encoder = 'Bunny'): Promise<void> {
  try {
    await wait();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (encoder !== 'Bunny' || !/Timeout:? \d+ ?ms|timed out/i.test(message) || !(await stillEncoding().catch(() => false))) throw error;
    test.info().annotations.push({ type: 'encode-timeout', description: `${what} (#929)` });
    test.skip(true, `${what}: Bunny did not finish encoding in time, a slow third-party encode, not a product failure (https://github.com/Al-Ummah-Now/AlUmmahNow/issues/929)`);
  }
}

/** An upload status that means Bunny has not finished (neither ready nor failed). */
export const encoding = (status: string | undefined | null) => !!status && status !== 'ready' && status !== 'failed';

interface EncodeJob {
  status: string;
  attempts?: number;
  error?: string;
  failedRungs?: string[];
}

/** Call inside the poll callback so a failed attempt ends the wait immediately. */
export function assertEncodeHealthy(what: string, job: EncodeJob | undefined): void {
  if (!job) return;
  const rungs = job.failedRungs?.length ? `failed rungs: ${job.failedRungs.join(', ')}` : '';
  if (job.status === 'failed' || job.error || rungs || (job.attempts ?? 0) > 1) {
    const detail = [job.error, rungs].filter(Boolean).join(', ');
    throw new Error(`${what} ${job.status} (attempt ${job.attempts ?? 'unknown'})${detail ? `: ${detail}` : ''}`);
  }
}

export interface R2View extends EncodeJob {
  access: 'pub' | 'priv';
  rev: string;
  queuedAt: string;
  startedAt?: string;
  readyAt?: string;
  renditions: string[];
  playUrl?: string;
}

export async function uploadTranscodeStatus(user: WebUser, id: string, channelId: string): Promise<R2View | undefined> {
  const res = await apiFetch(user, `/api/videos/${id}/upload-status`, { headers: { channelId }, cache: 'no-store' });
  const body = (await res.json().catch(() => ({}))) as { result?: { r2?: R2View } };
  const job = body.result?.r2;
  assertEncodeHealthy('R2 transcode', job);
  return job;
}
