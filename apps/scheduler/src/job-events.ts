/**
 * Scheduled publishes on the jobs dashboard (docs/admin/JOBS-DASHBOARD.md). A schedule is an R2 entry, so the run
 * says what it did with each one. A schedule still to come is a plan, not a job: it appears when it is first tried.
 */
import { emitJob, jobReason, type ExecutionContextLike, type JobState, type ScheduledVideoMetadata } from '@al-ummah/shared-types';
import type { Env } from './types';

export function emitPublishJob(
  env: Pick<Env, 'JOBS_QUEUE'>,
  ctx: ExecutionContextLike | undefined,
  video: ScheduledVideoMetadata,
  state: Extract<JobState, 'queued' | 'retrying' | 'succeeded' | 'failed'>,
  options: { error?: string; nextRunAt?: number; now?: number } = {}
): Promise<boolean> {
  const now = options.now ?? Date.now();
  return emitJob(env, ctx, {
    id: `publish:${video.videoId}`,
    src: 'publish',
    pipeline: 'publish',
    kind: 'scheduled-publish',
    item: { kind: 'video', id: video.videoId },
    channelId: video.channelId || null,
    state,
    reason: options.error ? jobReason(options.error) ?? 'unknown' : null,
    attempt: state === 'queued' ? 0 : (video.retryCount || 0) + 1,
    createdAt: Date.parse(video.scheduledPublishDate) || now,
    updatedAt: now,
    nextRunAt: options.nextRunAt ?? null,
    // What POST /failed/retry finds the entry by
    ref: { videoId: video.videoId, scheduledPublishDate: video.scheduledPublishDate },
  });
}
