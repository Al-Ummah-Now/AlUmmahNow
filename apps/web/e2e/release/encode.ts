import { test } from '@playwright/test';
import { apiFetch, type WebUser } from './web-session';
import { classifyEncodeWait, type BunnyProbe } from './vendor-rules';
import { skipVendorDegraded } from './vendor-skip';

export type { BunnyProbe };
export { skipVendorDegraded };

/**
 * Owner rules: a slow third-party encode is not a functional failure of our code (2026-11-12),
 * and the release does not block on vendor issues (2026-12-14). A wait for Bunny that times out
 * while Bunny itself (asked live, not our records) still has the video uploading or processing is
 * annotated `vendor-degraded` and skipped: the reporter lists it, the release goes on.
 *
 * `probe` says what Bunny reported for each video still waited for (bunnyProbe). A probe that is a
 * plain boolean (no live answer to go by) keeps the old `encode-timeout` skip, which the gate
 * still blocks on: unproven is ours. First-party timeouts and errors propagate to the test.
 */
export async function untilEncoded(
  what: string,
  wait: () => Promise<unknown>,
  probe: () => Promise<boolean | BunnyProbe | BunnyProbe[]>,
  encoder = 'Bunny',
): Promise<void> {
  const started = Date.now();
  try {
    await wait();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (encoder !== 'Bunny' || !/Timeout:? \d+ ?ms|timed out/i.test(message)) throw error;
    const answer = await probe().catch(() => false as const);
    if (typeof answer === 'boolean') {
      if (!answer) throw error;
      test.info().annotations.push({ type: 'encode-timeout', description: `${what} (#929)` });
      test.skip(true, `${what}: Bunny did not finish encoding in time and nothing proved it was Bunny's fault (https://github.com/Al-Ummah-Now/AlUmmahNow/issues/929)`);
      return;
    }
    const probes = Array.isArray(answer) ? answer : [answer];
    if (classifyEncodeWait(error, probes, encoder) !== 'vendor') throw error;
    skipVendorDegraded({
      provider: 'bunny',
      what,
      kind: 'encode-slow',
      waitedS: Math.round((Date.now() - started) / 1000),
      videos: probes.map((p) => ({ id: p.videoId, status: p.status, progress: p.progress })),
    });
  }
}

/**
 * Bunny's own state for one of `user`'s videos: GET /api/videos/:id/upload-status asks Bunny live
 * and answers `encodingStatus` only when Bunny answered (videoUploadStatus.ts). Without it the
 * probe is not live, and the wait is not counted as Bunny's fault.
 */
export async function bunnyProbe(user: Pick<WebUser, 'accessToken'>, videoId: string, channelId?: string): Promise<BunnyProbe> {
  const res = await apiFetch(user, `/api/videos/${videoId}/upload-status`, { headers: channelId ? { channelId } : {}, cache: 'no-store' }).catch(() => null);
  const body = (await res?.json().catch(() => ({}))) as { result?: { status?: string; encodingStatus?: { encodingProgress?: number } } } | undefined;
  const result = res?.ok ? body?.result : undefined;
  return { videoId, live: !!result?.encodingStatus, status: result?.status, progress: result?.encodingStatus?.encodingProgress };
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
