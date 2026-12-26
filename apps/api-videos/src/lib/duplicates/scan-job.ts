import {
  can, channelRoleOf, featureGate, isInternalVideoKey, type AdminJob,
} from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import { createJob, type JobEnv, type JobOutcome } from '../admin/jobs';
import { managedDuplicateChannelPage } from './access';
import { duplicateActorMayWork } from './jobs';
import { loadChannelRecord } from '../channelAccess';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { eligibleDuplicateVideo, indexDuplicateEvidence, removeDuplicateEvidence, type EvidenceVideo } from './index-evidence';
import { scanDuplicateEvidencePage } from './scan-evidence';
import { MediaServiceBusy } from './media-evidence';
import { MediaReadPending, mediaProgressFor, SlicedMedia } from './scan-media';

export const DUPLICATE_SCAN = 'duplicates.scan';
const SYSTEM_ACTOR = 'duplicates-system';

export interface DuplicateScanEnv extends JobEnv {
  SEARCH_DB: D1Database;
  videos: R2Bucket;
  channels?: R2Bucket;
  MEDIA_ORIGINALS?: R2Bucket;
  FEATURES_FORCE_OFF?: string;
  [binding: string]: unknown;
}

function channelMayScan(channel: Awaited<ReturnType<typeof loadChannelRecord>>, actorId: string): boolean {
  return !!channel && !channel.isDeleted && !channel.isSuspended &&
    !(channel as { isHidden?: boolean }).isHidden &&
    (actorId === SYSTEM_ACTOR || can(channelRoleOf(channel, actorId), 'video.edit'));
}

function scanInputs(video: EvidenceVideo) {
  return [
    video.channelId, video.uploadRound ?? 0, video.title, video.titleLocalized?.en, video.titleLocalized?.ar,
    video.duration ?? null, video.importedFrom, video.uploadFingerprint, video.thumbnailUrl, video.r2?.rev,
  ];
}

/** Called after a successful write, including imported metadata and readiness changes. */
export async function queueDuplicateScanForVideo(env: DuplicateScanEnv, raw: unknown): Promise<void> {
  const video = raw as EvidenceVideo | null;
  if (!env.ADMIN_JOBS_QUEUE || !env.SEARCH_DB || !video?.channelId || !video.id || isInternalVideoKey(video.id)) return;
  if (!(await featureGate(env, 'duplicates')).on) return;
  try {
    if (!eligibleDuplicateVideo(video)) {
      await removeDuplicateEvidence(env.SEARCH_DB, video.id);
      return;
    }
    const signature = hex(await sha256(JSON.stringify(scanInputs(video))));
    const existing = await env.SEARCH_DB.prepare(
      'SELECT 1 FROM duplicate_evidence WHERE video_id = ? AND input_revision = ?',
    ).bind(video.id, signature).first();
    if (existing) return;
    // Give later reconciliation a fresh request even when the same inputs recur.
    const day = new Date().toISOString().slice(0, 10);
    const id = hex(await sha256(JSON.stringify([DUPLICATE_SCAN, video.id, signature, day])));
    await createJob(env, {
      id, kind: DUPLICATE_SCAN, targetKind: 'duplicates', targetId: video.id, actorId: SYSTEM_ACTOR,
      params: { videoId: video.id },
    });
  } catch (error) {
    logger.warn('[Duplicates] Could not queue a video scan', { videoId: video.id, error });
  }
}

/** A busy media service (it reads one video at a time per object) is waited for this often, then counts as a failure. */
export const MEDIA_BUSY_WAITS = 20;
const MEDIA_BUSY_SECONDS = 30;
export const MEDIA_BUSY_NOTE = 'Waiting for the media service, which is busy';

/** Why a video's own scan job retries: the delivery before it was cut off while reading the media. */
export const MEDIA_CUT_OFF = 'Reading the video\'s media was cut off (a CPU, memory or time limit); trying again';

/**
 * The media read of one video, as a job of its own (a scan over many videos left it out after a cut-off delivery).
 * Idempotent: one job per video and input revision, so a rescan of the same inputs never queues a second one, and a
 * failed one stays failed until an admin presses Retry on the Errors page.
 */
export async function queueDuplicateMediaRead(env: DuplicateScanEnv, videoId: string, inputRevision: string): Promise<void> {
  if (!env.ADMIN_JOBS_QUEUE) return;
  const id = hex(await sha256(JSON.stringify([DUPLICATE_SCAN, 'media', videoId, inputRevision])));
  try {
    await createJob(env, { id, kind: DUPLICATE_SCAN, targetKind: 'duplicates', targetId: videoId, actorId: SYSTEM_ACTOR, params: { videoId } });
  } catch (error) {
    // The scan goes on; the next reconciliation queues it again
    logger.warn('[Duplicates] Could not queue the media read of a video', { videoId, error: error instanceof Error ? error.message : String(error) });
  }
}

export async function duplicateInputRevision(video: EvidenceVideo): Promise<string> {
  return hex(await sha256(JSON.stringify(scanInputs(video))));
}

async function nextVideoId(db: D1Database, after: string, channelId?: string): Promise<string | null> {
  const stmt = channelId
    ? db.prepare("SELECT id FROM content_ownership WHERE kind = 'video' AND channel_id = ? AND id > ? ORDER BY id LIMIT 1").bind(channelId, after)
    : db.prepare("SELECT id FROM content_ownership WHERE kind = 'video' AND id > ? ORDER BY id LIMIT 1").bind(after);
  return (await stmt.first<{ id: string }>())?.id ?? null;
}

export async function runDuplicateScanStep(env: DuplicateScanEnv, job: AdminJob): Promise<JobOutcome> {
  if (!(await featureGate(env, 'duplicates')).on) {
    return { done: false, params: job.params, result: job.result ?? {}, delaySeconds: 300, note: 'Feature is disabled' };
  }
  const params = { ...job.params };
  const isAutomation = job.actorId === SYSTEM_ACTOR;
  const isSystem = isAutomation || params.staff === true;
  const authority = isSystem ? SYSTEM_ACTOR : job.actorId;
  if (!isAutomation && !(await duplicateActorMayWork(env, job.actorId))) {
    return { done: true, result: { code: 'forbidden', processed: 0 } };
  }
  const requestedChannel = typeof params.channelId === 'string' ? params.channelId : undefined;
  const allManaged = !isSystem && !requestedChannel;
  let channelId = typeof params.activeChannel === 'string' ? params.activeChannel : requestedChannel;
  if (allManaged && !channelId) {
    const afterChannel = typeof params.afterChannel === 'string' ? params.afterChannel : '';
    const [next] = await managedDuplicateChannelPage(env.SEARCH_DB, job.actorId, afterChannel, 1);
    if (!next) return { done: true, result: { processed: Number(job.result?.processed ?? 0) } };
    channelId = next;
    params.activeChannel = channelId;
  }
  const requestedVideo = typeof params.videoId === 'string' ? params.videoId : undefined;
  if (channelId && !channelMayScan(await loadChannelRecord(env, channelId), authority)) {
    if (allManaged) {
      return {
        done: false, params: { ...job.params, activeChannel: undefined, after: undefined, active: undefined, candidate: undefined, media: undefined, afterChannel: channelId }, result: { processed: Number(job.result?.processed ?? 0) },
      };
    }
    return { done: true, result: { code: 'forbidden', processed: 0 } };
  }

  const after = typeof params.after === 'string' ? params.after : '';
  const active = typeof params.active === 'string' ? params.active : undefined;
  const videoId = active ?? requestedVideo ?? await nextVideoId(env.SEARCH_DB, after, channelId);
  let processed = Number(job.result?.processed ?? 0);
  // The reason shown for a wait goes with the wait
  let waited: { note?: null } = {};
  if (!videoId) {
    if (channelId) await recordDuplicateScan(env.SEARCH_DB, channelId);
    if (allManaged) return { done: false, params: { ...job.params, activeChannel: undefined, after: undefined, active: undefined, candidate: undefined, media: undefined, afterChannel: channelId }, result: { processed } };
    return { done: true, result: { processed } };
  }

  const video = await new R2Repository<EvidenceVideo>(env.videos).getObject(videoId);
  const videoChannelId = video?.channelId;
  if (!video || !videoChannelId || (channelId && videoChannelId !== channelId) ||
      !channelMayScan(await loadChannelRecord(env, videoChannelId), authority)) {
    if (job.actorId === SYSTEM_ACTOR && (!video || !videoChannelId || !channelId)) {
      await removeDuplicateEvidence(env.SEARCH_DB, videoId);
    }
  } else {
    // Status 'running': the delivery before this one was cut off here (CPU, memory or time limit), with nothing recorded
    // after the last step it finished. The media read keeps its progress in params.media, one bounded slice per delivery
    const cutOff = !active && job.status === 'running';
    const inputRevision = await duplicateInputRevision(video);
    const progress = mediaProgressFor(params.media, videoId, inputRevision);
    if (cutOff && requestedVideo) {
      // One video's own job: its media is the whole point, so it is read on after a backoff, from the last slice it
      // finished. The job's last delivery ends failed with the reason, and the Errors page item has Retry, which
      // continues from that slice too (admin jobs framework).
      logger.warn('[Duplicates] Reading the video\'s media was cut off; trying again', { jobId: job.id, videoId, claimedAt: job.updatedAt, attempt: job.attempts, offset: progress.original?.offset ?? progress.renditionHash?.offset ?? 0 });
      return { retryError: MEDIA_CUT_OFF, params: { ...params, media: progress }, result: job.result ?? {} };
    }
    if (progress.waits) waited = { note: null };
    let skipMedia = false;
    if (cutOff) {
      const cutOffs = (progress.cutOffs ?? 0) + 1;
      if (cutOffs < 2) {
        // A slice is bounded, so one cut-off is usually the platform's: the next delivery reads on from the last slice
        logger.warn('[Duplicates] A media read was cut off; reading on from its last slice', { jobId: job.id, videoId, claimedAt: job.updatedAt, offset: progress.original?.offset ?? progress.renditionHash?.offset ?? 0 });
        return { done: false, params: { ...params, media: { ...progress, cutOffs } }, result: { processed } };
      }
      // Cut off again at the same point: a scan over many videos moves on (one video must not hold the rest back) and
      // hands this video's media to a job of its own: queued once per input revision, read with backoff, and flagged
      // with Retry if it never completes
      logger.warn('[Duplicates] Video indexed without its media: the delivery reading it was cut off; its media is read in a job of its own', { jobId: job.id, videoId, claimedAt: job.updatedAt });
      await queueDuplicateMediaRead(env, videoId, inputRevision);
      skipMedia = true;
    }
    let evidence: unknown = active;
    if (!evidence) {
      try {
        evidence = await indexDuplicateEvidence(env, video, inputRevision, skipMedia ? null : new SlicedMedia(env, video, progress));
      } catch (error) {
        if (error instanceof MediaServiceBusy) {
          const media = { ...progress, cutOffs: 0, waits: (progress.waits ?? 0) + 1 };
          if (media.waits > MEDIA_BUSY_WAITS) return { retryError: error.message, params: { ...params, media }, result: { processed } };
          return { done: false, params: { ...params, media }, result: { processed }, delaySeconds: MEDIA_BUSY_SECONDS, note: MEDIA_BUSY_NOTE };
        }
        if (!(error instanceof MediaReadPending)) throw error;
        // This delivery's read is done; the next one continues it
        return { done: false, params: { ...params, media: { ...error.progress, cutOffs: 0 } }, result: { processed }, ...waited };
      }
      delete params.media;
    }
    if (evidence) {
      const cursor = typeof params.candidate === 'string' ? params.candidate : '';
      const page = await scanDuplicateEvidencePage(env.SEARCH_DB, videoId, cursor);
      if (page.nextCursor) return {
        done: false, params: { ...params, active: videoId, candidate: page.nextCursor }, result: { processed }, ...waited,
      };
    }
  }
  processed++;
  if (requestedVideo || isSystem) {
    if (videoChannelId) await recordDuplicateScan(env.SEARCH_DB, videoChannelId);
    if (requestedVideo) return { done: true, result: { processed } };
  }
  delete params.active;
  delete params.candidate;
  delete params.media;
  return { done: false, params: { ...params, after: videoId }, result: { processed }, ...waited };
}


async function recordDuplicateScan(db: D1Database, channelId: string) {
  await db.prepare(`
    INSERT INTO duplicate_scan_state(channel_id, last_scanned_at) VALUES (?, ?)
    ON CONFLICT(channel_id) DO UPDATE SET last_scanned_at = excluded.last_scanned_at
  `).bind(channelId, new Date().toISOString()).run();
}

export async function queueDuplicateReconciliation(env: DuplicateScanEnv): Promise<void> {
  if (!env.ADMIN_JOBS_QUEUE || !env.SEARCH_DB || !(await featureGate(env, 'duplicates')).on) return;
  const week = Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
  const id = hex(await sha256(JSON.stringify([DUPLICATE_SCAN, 'reconcile', week])));
  await createJob(env, {
    id, kind: DUPLICATE_SCAN, targetKind: 'duplicates', targetId: 'reconcile', actorId: SYSTEM_ACTOR,
  });
}
