import type { ScheduledVideoMetadata, VideoObject } from '@al-ummah/shared-types';
import Queue, { MessageType } from './queue';
import { CREATE_ONLY } from './r2Repo';

const MIN_LEAD_MS = 5 * 60 * 1000;
const MAX_LEAD_MS = 365 * 24 * 60 * 60 * 1000;

export type ScheduleDateProblem = 'invalid' | 'too_soon' | 'too_far';

export function scheduleDateProblem(date: Date, now: Date): ScheduleDateProblem | null {
  if (Number.isNaN(date.getTime())) return 'invalid';
  if (date.getTime() < now.getTime() + MIN_LEAD_MS) return 'too_soon';
  if (date.getTime() > now.getTime() + MAX_LEAD_MS) return 'too_far';
  return null;
}

/** Date as the viewer's zone shows it; falls back to UTC for an unknown zone. */
export function formatLocalDate(date: Date, timezone: string): string {
  try {
    // locale-format: machine (API field localScheduledDate, en-US in the video's zone; pages format scheduledAt themselves)
    return date.toLocaleString('en-US', { timeZone: timezone });
  } catch {
    return date.toISOString();
  }
}

/** Why a video can't be scheduled, checked on the fresh copy inside a conditional write. */
export function scheduleRefusal(video: VideoObject): 'Already published' | 'Already scheduled' | 'Waiting for its premiere' | null {
  if (video.isPublic) return 'Already published';
  if (video.premiereHold) return 'Waiting for its premiere';
  if (video.scheduledPublishStatus === 'scheduled' || video.scheduledPublishStatus === 'publishing') return 'Already scheduled';
  return null;
}

/** Marks the fresh copy scheduled (run it inside R2Repository.updateObjectOrReject). */
export function applySchedule(video: VideoObject, options: { date: Date; timezone: string; userId: string; now: Date }): void {
  video.scheduledPublishDate = options.date.toISOString();
  video.scheduledPublishTimezone = options.timezone;
  video.scheduledPublishStatus = 'scheduled';
  video.scheduledBy = options.userId;
  video.scheduledAt = options.now.toISOString();
  video.isDraft = false;
}

/**
 * Is this the schedule the same request made before? Its answer may never have arrived, so the caller asks again
 * (AUN-959). Also once that schedule published the video; not when it is public for another reason, or deleted.
 */
export function isSameSchedule(video: VideoObject & { isDeleted?: boolean }, request: { date: Date; timezone: string; userId: string }): boolean {
  if (video.isDeleted || video.premiereHold || video.scheduledBy !== request.userId || video.scheduledPublishTimezone !== request.timezone) return false;
  if (Date.parse(video.scheduledPublishDate ?? '') !== request.date.getTime()) return false;
  if (video.isPublic) return video.scheduledPublishStatus === 'published' && video.publishedViaSchedule === true;
  return video.scheduledPublishStatus === 'scheduled' || video.scheduledPublishStatus === 'publishing';
}

const scheduleBucketOf = (env: { SCHEDULED_VIDEOS?: unknown; [binding: string]: unknown }): R2Bucket => {
  const bucket = (env.SCHEDULED_VIDEOS || env['scheduled-videos']) as R2Bucket | undefined;
  if (!bucket) throw new Error('Scheduled videos bucket not configured');
  return bucket;
};

/** The scheduler's entry key: UTC day and hour of the publish time. */
const entryKey = (date: Date, videoId: string): string => {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}/${pad(date.getUTCHours())}/${videoId}.json`;
};

/**
 * Does the scheduler know about this schedule? It reads only its own entries, so a video marked scheduled without one is
 * never published. After the publish time the entry may wait under the hour of a retry (at most 8 minutes ahead,
 * apps/scheduler/src/retry.ts), or under failed/, where an admin has it.
 */
export async function schedulerHasEntry(env: { SCHEDULED_VIDEOS?: unknown; [binding: string]: unknown }, videoId: string, date: Date, now = new Date()): Promise<boolean> {
  const bucket = scheduleBucketOf(env);
  if (await bucket.head(entryKey(date, videoId))) return true;
  if (date > now) return false;
  const hour = 60 * 60 * 1000;
  const times = [date.getTime(), date.getTime() + hour, now.getTime(), now.getTime() + 8 * 60 * 1000];
  const keys = new Set(times.map((time) => entryKey(new Date(time), videoId)));
  const found = await Promise.all([...keys].flatMap((key) => [bucket.head(key), bucket.head(`failed/${key}`)]));
  return found.some(Boolean);
}

/**
 * Tells the scheduler worker about a schedule already saved on the video, and queues the event. `onlyIfMissing`: an entry
 * that is there by now is left as it is, and nothing is queued.
 */
export async function announceSchedule(
  env: { queue: unknown; SCHEDULED_VIDEOS?: unknown; [binding: string]: unknown },
  video: VideoObject,
  options: { date: Date; timezone: string; notifyOnPublish: boolean; userId: string; onlyIfMissing?: boolean },
): Promise<void> {
  const { date, timezone, notifyOnPublish, userId } = options;
  const metadata: ScheduledVideoMetadata = {
    videoId: video.id,
    title: video.title,
    channelId: video.channelId || '',
    userId: video.userId,
    scheduledPublishDate: date.toISOString(),
    timezone,
    localScheduledDate: formatLocalDate(date, timezone),
    notifyOnPublish,
    retryCount: 0,
  };

  const written = await scheduleBucketOf(env).put(entryKey(date, video.id), JSON.stringify(metadata), {
    httpMetadata: { contentType: 'application/json' },
    ...(options.onlyIfMissing ? { onlyIf: CREATE_ONLY } : {}),
  });
  if (!written) return;

  await new Queue(env.queue as never).send(MessageType.VideoEdit, {
    videoId: video.id,
    userId,
    channelId: video.channelId,
    timestamp: new Date().toISOString(),
    action: 'schedule',
    scheduledDate: date.toISOString(),
  });
}
