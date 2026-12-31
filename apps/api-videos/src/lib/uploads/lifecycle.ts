/**
 * The end of an upload: completed, or flagged for a re-upload. Never silent.
 *
 * - markUploadComplete: Bunny holds every byte -> `processing`, once
 *   (idempotent), and the post-upload steps are enqueued.
 * - flagNeedsReupload: an upload that cannot finish (the browser gave up, the
 *   bytes are gone at Bunny) -> `failed` with
 *   `processingIssue { kind: 'needs_reupload' }`, and a VideoUploadFailed
 *   message. The processor stores the uploader's notification; the uploader's
 *   video list shows a Re-upload action; admins see it in the processing-health
 *   view (`processingIssue.kind === 'needs_reupload'`, lib/processing).
 * - sweepStalledUploads: the hourly safety net for uploads nobody reports
 *   (tab closed for good): completes the ones whose bytes are all here and flags
 *   the ones whose bytes are gone. One that only waits is left alone: it is kept
 *   14 days after its last byte, then removed after a notice (reaper.ts).
 *
 * Re-uploading the same video (uploadResume) or its next piece (reopenStoppedUpload)
 * clears the flag; completing does too.
 */
import { isSourceChanged, isUploadClosed, usableBunnyRef, waitsForBunny } from '../media/source-changed';
import { r2UploadOffset } from '../media/r2-tus';
import { z } from 'zod';
import R2Repository from '../r2Repo';
import { Video as BusinessVideo } from '../types';
import Queue, { MessageType } from '../queue';
import { logger } from '../logger';
import { processingAttempt } from '../notification-events';
import { bunnyTusRequestHeaders } from '../bunny/tus';
import { startProcessingLoop, type ProcessingEnv } from '../processing/loop';
import { refundUploadSession } from '../../middleware/upload-limits';
import { enqueueTranscode, type MediaEnv } from '../media/r2-delivery';
import { completeOriginal } from '../media/originals';
import { reviewGateFor, type ReviewGateEnv } from '../review/gate';
import { queueReviewScan } from '../review/scan';
import { KEEP_UPLOAD_MS } from './keep';
import { dropForgottenProgress, endProgress } from './progress';
import { goOnInOwnStorage, startBunnySend } from './bunny-lost';
import { isGoneStatus } from '../bunny/tus-upload';

export interface VideoTusUpload {
  sessionId: string;
  /** Bunny's upload URL; empty when the upload goes to our own TUS server (target r2) */
  bunnyUploadUrl: string;
  /** Where the bytes go: Bunny's TUS (default, also every upload from before providers) or ours, into R2 */
  target?: 'bunny' | 'r2';
  fileSize: number;
  /** The file it was created for, as its client named it, and the SHA-256 of its first and last MiB (lib/uploads/same-file.ts) */
  fileName?: string;
  fileHash?: string;
  createdAt: string;
  /** An admin's import (lib/bunny/tus.ts TusProxySession.adminImport): the importing admin needs no role on the channel */
  adminImport?: true;
  /** The video's uploadRound when this upload was created */
  uploadRound?: number;
}

export type UploadVideo = z.infer<typeof BusinessVideo> & {
  tusUpload?: VideoTusUpload;
  /** Written by the sweep until 2026-12-28; removed when the record is next written */
  uploadWatch?: unknown;
};

interface SecretLike { text?(): Promise<string>; get?(): Promise<string> }

export interface UploadLifecycleEnv {
  videos: R2Bucket;
  channels?: R2Bucket;
  queue?: unknown;
  PROCESSING_CHECK_QUEUE?: unknown;
  SEARCH_DB?: D1Database;
  'bunny-stream-key': SecretLike | string;
  bunny_stream_library_id: SecretLike | string;
  global_settings?: unknown;
  MEDIA_ORIGINALS?: R2Bucket;
  VIDEO_REVIEW_ALLOWED?: string;
}

/** Removed, or stopped (the reaper, a channel move): no upload step brings it back. */
export const isStoppedUpload = (video: unknown): boolean => {
  const { abandoned, isDeleted } = (video ?? {}) as { abandoned?: unknown; isDeleted?: unknown };
  return !!abandoned || isDeleted === true;
};

const UNFINISHED = new Set(['initiated', 'uploading', 'failed', undefined]);

/** What a refund reads and writes on the video record. */
export interface RefundableUpload {
  /** When its upload session was given back: once only, whichever path gives it back first */
  uploadRefundedAt?: string;
  /** An admin's import (wiki TOOLS-ADMIN TA-5): never counted against the owner's plan */
  adminImport?: true;
  /** Counted at initiate and given back there (a Move from YouTube item on a tier where imports are free) */
  uploadUncharged?: true;
  /** A record written before adminImport was kept on the video: its TUS session says so */
  tusUpload?: { adminImport?: true } | null;
}

/**
 * Whether this video's upload session may be given back now, marking it so (call inside the write that
 * records the failure): never twice (a flagged upload resumed and refused again, a Processing retry refused
 * again), and never one that was not counted (an admin's import, a free import).
 */
export function claimSessionRefund(video: object, nowIso: string): boolean {
  const v = video as RefundableUpload;
  if (v.uploadRefundedAt || v.adminImport || v.tusUpload?.adminImport || v.uploadUncharged) return false;
  v.uploadRefundedAt = nowIso;
  return true;
}

/** Drop the upload-side flags once the bytes are in (or a re-upload starts). */
function clearUploadFlags(video: UploadVideo): void {
  if (video.processingIssue?.kind === 'needs_reupload') delete video.processingIssue;
  delete video.uploadWatch;
  // A new upload gets its own "ready" / "failed" announcement
  delete (video as { processingAnnounced?: unknown }).processingAnnounced;
}

/** The size of the file that arrived whole, which no provider's own numbers change (lib/admin/channelVideos.ts compares files by it). */
function keepUploadedBytes(video: object, bytes: number): boolean {
  const v = video as { uploadedBytes?: number };
  if (!(bytes > 0) || v.uploadedBytes === bytes) return false;
  v.uploadedBytes = bytes;
  return true;
}

/**
 * Bunny has every byte: mark the video `processing` and enqueue the
 * post-upload steps. Idempotent: only the call that moves the video sends the
 * message, so a retried final PATCH, a HEAD after completion or the sweep
 * never process it twice. Never throws.
 */
export async function markUploadComplete(
  env: UploadLifecycleEnv,
  /** uploadKey: the TUS upload that finished (its parts are the original; lib/media/originals.ts) */
  upload: { videoId: string; userId: string; fileSize: number; uploadId?: string; uploadKey?: string },
): Promise<boolean> {
  try {
    const repository = new R2Repository<UploadVideo>(env.videos);
    let changed = false;
    // Pre-publication review (wiki AUN-VIDEO-REVIEW): decided before the video can turn ready, so
    // a gated upload is never visible to others, not even for a moment. Null with mode off/shadow.
    const current = await repository.getObject(upload.videoId);
    const gate = current ? await reviewGateFor(env as ReviewGateEnv, current as { channelId?: string | null }) : null;
    // Bunny lost this upload: the send of the whole file is queued before the video turns processing, so it is never
    // forgotten (bunny-lost.ts). Not queued: the upload stays open and is completed by the next HEAD or the sweep
    const wait = waitsForBunny(current);
    if (wait && !isStoppedUpload(current) && !isUploadClosed(current)) await startBunnySend(env as never, upload.videoId, wait);
    // Conditional write on the fresh video (SCALABILITY-AUDIT AV-3); a video
    // that processing already marked ready stays ready.
    await repository.updateObject(upload.videoId, (video) => {
      changed = false;
      // Late bytes do not bring it back
      if (isStoppedUpload(video)) return false;
      // Its bytes were not the file (an admin's import reopens it first), or it was refused as too long
      if (isUploadClosed(video)) return false;
      if (video.uploadStatus === 'ready' || video.uploadStatus === 'processing') {
        const counted = keepUploadedBytes(video, upload.fileSize);
        if (!video.tusUpload && !video.uploadWatch) return counted;
        delete video.tusUpload;
        delete video.uploadWatch;
        return true;
      }
      video.uploadStatus = 'processing';
      keepUploadedBytes(video, upload.fileSize);
      if (gate?.state && !(video as { review?: unknown }).review) (video as { review?: unknown }).review = gate.state;
      // Both sources' time to playable start here (epic #687)
      (video as { uploadCompletedAt?: string }).uploadCompletedAt = new Date().toISOString();
      delete video.tusUpload;
      clearUploadFlags(video);
      changed = true;
      return true;
    });
    if (!changed) return false;
    await endProgress(env, upload.videoId);

    await new Queue(env.queue).send(MessageType.VideoUploadCompleted, {
      videoId: upload.videoId,
      userId: upload.userId,
      uploadId: upload.uploadId,
      fileSize: upload.fileSize,
      timestamp: new Date().toISOString(),
    });
    // Dual write: the same upload transcoded to R2 by apps/media (lib/media/r2-delivery.ts; never throws)
    // Our own original (TUS PATCH copies, docs/media-delivery/ORIGINALS.md): when it covers the file, the
    // R2 transcode reads it now instead of waiting for Bunny's encode
    const original = await completeOriginal(env as never, upload.videoId, upload.fileSize, upload.uploadKey);
    // R2 the only copy (Bunny does not take this upload): the original is the upload, so a gap in it
    // means bytes never arrived; the uploader re-uploads (no other copy to transcode from)
    const onBunny = !!current && !!usableBunnyRef(current);
    // An upload Bunny gets again: the send looks at the parts itself
    if (!onBunny && !original && !wait) {
      logger.warn('[Uploads] Upload marked complete but our copy has a gap; asking for a re-upload', { videoId: upload.videoId, fileSize: upload.fileSize });
      await flagNeedsReupload(env, upload.videoId, { reason: 'The uploaded file did not arrive complete', source: 'sweep', processing: true });
      return true;
    }
    const transcode = await enqueueTranscode(env as unknown as MediaEnv, upload.videoId, 'upload', { uploaderId: upload.userId });
    // Not transcoded (R2 delivery off, an E2E account): the review cannot wait for frames, so a gated
    // or shadow upload is checked now on its metadata and thumbnail (partial: held for a person)
    if (!transcode.queued && (gate?.state || gate?.mode === 'shadow')) {
      await queueReviewScan(env as never, upload.videoId, { trigger: 'upload' });
    }
    // Check Bunny until the encode finishes (lib/processing/loop.ts). Without a Bunny copy the R2
    // transcode's job events make the video ready (lib/media/r2-delivery.ts applyJobEvent)
    if (onBunny) {
      await startProcessingLoop(env as unknown as ProcessingEnv, upload.videoId, { reason: 'upload-complete' }).catch((error) =>
        logger.error('[Uploads] Could not start the processing check loop', { videoId: upload.videoId, error: error instanceof Error ? error.message : String(error) }),
      );
    }
    logger.info('[Uploads] Upload completed', { videoId: upload.videoId, fileSize: upload.fileSize });
    return true;
  } catch (error) {
    logger.error('[Uploads] Marking the upload complete failed (bytes are at Bunny; uploadComplete, the next HEAD or the sweep retries it)', {
      videoId: upload.videoId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** `closed`: refused for good (source changed, longer than the plan allows): left as it is, its reason kept */
export type FlagResult = 'flagged' | 'already-flagged' | 'finished' | 'missing' | 'forbidden' | 'closed';

/** The open upload whose first bytes are in our own storage: the same file goes on from there. Null when they are not, or nobody can say. */
async function keptUpload(env: UploadLifecycleEnv, repository: R2Repository<UploadVideo>, videoId: string): Promise<string | null> {
  try {
    const uploadKey = (await repository.getObject(videoId))?.tusUpload?.sessionId;
    return uploadKey && (await r2UploadOffset(env as never, videoId, uploadKey)) > 0 ? uploadKey : null;
  } catch (error) {
    logger.warn('[Uploads] Could not see what is stored of an upload', { videoId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * The upload cannot finish: `failed` + needs_reupload, and the uploader and
 * admins are told (VideoUploadFailed -> uploader notification; the flag is in
 * the processing-health view). Idempotent: an already flagged video is not
 * announced again. A finished video is never flagged.
 */
export async function flagNeedsReupload(
  env: UploadLifecycleEnv,
  videoId: string,
  opts: { reason: string; source: 'client' | 'sweep'; ownerId?: string; now?: Date; /** Also when it counts as uploaded: a check of the stored file found a gap */ processing?: boolean },
): Promise<FlagResult> {
  const now = opts.now ?? new Date();
  const repository = new R2Repository<UploadVideo>(env.videos);
  const kept = await keptUpload(env, repository, videoId);
  let result = 'missing' as FlagResult;
  let flagged: UploadVideo | null = null;
  let refund = false;
  const saved = await repository.updateObject(videoId, (video) => {
    flagged = null;
    refund = false;
    if (isStoppedUpload(video)) {
      result = 'missing';
      return false;
    }
    if (opts.ownerId !== undefined && video.userId !== opts.ownerId) {
      result = 'forbidden';
      return false;
    }
    // A refused upload stays refused: flagging it for a re-upload would erase the reason (Studio's
    // "longer than your plan allows") and reopen it to resume without a new upload counted
    if (isUploadClosed(video)) {
      result = 'closed';
      return false;
    }
    if (!UNFINISHED.has(video.uploadStatus) && !(opts.processing && video.uploadStatus === 'processing')) {
      result = 'finished';
      return false;
    }
    if (video.uploadStatus === 'failed' && video.processingIssue?.kind === 'needs_reupload') {
      result = 'already-flagged';
      return false;
    }
    video.uploadStatus = 'failed';
    video.processingIssue = { kind: 'needs_reupload', reason: opts.reason.slice(0, 500), at: now.toISOString(), ...(kept && video.tusUpload?.sessionId === kept ? { canContinue: true } : {}) };
    delete video.uploadWatch;
    video.dateModified = now.toISOString();
    refund = claimSessionRefund(video, now.toISOString());
    result = 'flagged';
    flagged = video;
    return true;
  });
  if (!saved) return 'missing';
  if (result !== 'flagged' || !flagged) return result;

  const video = flagged as UploadVideo;
  logger.warn('[Uploads] Upload needs a re-upload', { videoId, userId: video.userId, source: opts.source, reason: opts.reason });
  // The failed upload gives its session back to the tier holder it was counted against (once)
  if (refund) {
    await refundUploadSession(env.SEARCH_DB, await uploadSubjectOf(env, video), video.dateCreated, { source: opts.source, nowMs: now.getTime() }).catch((error) =>
      logger.error('[Uploads] Upload session refund failed', { videoId, error: error instanceof Error ? error.message : String(error) }),
    );
  }
  await new Queue(env.queue).send(MessageType.VideoUploadFailed, {
    videoId,
    userId: video.userId,
    channelId: video.channelId,
    title: video.title,
    error: opts.reason,
    attempt: processingAttempt({ ...video, id: videoId }, 'failed'),
    kind: 'needs_reupload',
    source: opts.source,
    timestamp: now.toISOString(),
  });
  return 'flagged';
}

/** Whose creator-tier counters an upload moved: the channel owner, else the uploader. */
/** The tier holder an upload counts against: the channel owner, else the uploader. */
export async function uploadSubjectOf(env: Pick<UploadLifecycleEnv, 'channels'>, video: Pick<UploadVideo, 'channelId' | 'userId'>): Promise<string> {
  const channelId = video.channelId;
  if (!channelId || channelId === video.userId || !env.channels) return video.userId;
  try {
    const channel = (await (await env.channels.get(channelId))?.json<{ userId?: string }>()) ?? null;
    return channel?.userId || video.userId;
  } catch {
    return video.userId;
  }
}

/** A re-upload of the same video starts: back to `uploading`, flag cleared. */
export function reopenForReupload(video: UploadVideo): boolean {
  if (video.uploadStatus !== 'failed' || video.processingIssue?.kind !== 'needs_reupload') return false;
  // Only an admin's import sends that file again (uploadInitiate.ts continueVideoId)
  if (isSourceChanged(video)) return false;
  video.uploadStatus = 'uploading';
  clearUploadFlags(video);
  return true;
}

/**
 * The next piece of an upload that was marked failed before all of it arrived (its app gave up, or a sweep of an
 * older version did): it goes on where it stopped. False when it may not: closed, removed, or not this upload.
 */
export async function reopenStoppedUpload(env: Pick<UploadLifecycleEnv, 'videos'>, videoId: string, uploadKey: string): Promise<boolean> {
  let open = false;
  await new R2Repository<UploadVideo>(env.videos).updateObject(videoId, (video) => {
    open = !isStoppedUpload(video) && !isUploadClosed(video);
    if (!open || video.uploadStatus !== 'failed') return false;
    // Completing takes tusUpload off the record: while it is there, bytes are missing
    open = video.tusUpload?.sessionId === uploadKey || video.processingIssue?.kind === 'needs_reupload';
    if (!open) return false;
    video.uploadStatus = 'uploading';
    clearUploadFlags(video);
    delete video.processingIssue;
    video.dateModified = new Date().toISOString();
    return true;
  });
  return open;
}

/** An upload whose record nobody wrote for this long is looked at: its last step may have been lost. */
export const QUIET_AFTER_MS = 3600 * 1000;
/** Initiated but never started (no TUS upload created) for this long. A queued file may wait for days on a slow line. */
export const NEVER_STARTED_AFTER_MS = KEEP_UPLOAD_MS;
/** Where the last sweep stopped (global_settings) */
export const SWEEP_CURSOR_KEY = 'ops/upload-sweep.json';
const SWEEP_LIMIT = 50;

export interface StalledSweepStats {
  candidates: number;
  waiting: number;
  completed: number;
  flagged: number;
  expired: number;
  skipped: number;
  errors: number;
}

function ageMs(iso: string | undefined, now: Date): number {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? now.getTime() - t : 0;
}

/**
 * Hourly: unfinished uploads whose record is quiet (content_ownership: upload_status initiated/uploading, not
 * modified for QUIET_AFTER_MS), a page a run in id order, so that uploads that wait for days never keep others from
 * their turn. For each, the stored bytes decide: every byte there -> complete; upload gone at Bunny -> flag; some of it
 * missing -> it waits; gone at Bunny but in our own storage -> it goes on there (bunny-lost.ts); never started for NEVER_STARTED_AFTER_MS -> expire quietly.
 * Bunny or storage trouble skips the video until the next round.
 */
export async function sweepStalledUploads(
  env: UploadLifecycleEnv,
  opts: { now?: Date; limit?: number; fetchImpl?: typeof fetch } = {},
): Promise<StalledSweepStats> {
  const now = opts.now ?? new Date();
  const doFetch = opts.fetchImpl ?? fetch;
  const stats: StalledSweepStats = { candidates: 0, waiting: 0, completed: 0, flagged: 0, expired: 0, skipped: 0, errors: 0 };
  if (!env.SEARCH_DB) return stats;

  const cutoff = now.getTime() - QUIET_AFTER_MS;
  const limit = opts.limit ?? SWEEP_LIMIT;
  const settings = env.global_settings as R2Bucket | undefined;
  const after = (await (await settings?.get(SWEEP_CURSOR_KEY))?.json<{ after?: string }>().catch(() => null))?.after ?? '';
  // One seek of (kind, upload_status, id) for each status
  const rows = await env.SEARCH_DB.prepare(
    ['initiated', 'uploading'].map((status) => `SELECT * FROM (SELECT id FROM content_ownership
      WHERE kind = 'video' AND upload_status = '${status}' AND id > ?1 AND is_deleted = 0 AND COALESCE(updated_at, created_at, 0) < ?2
      ORDER BY id LIMIT ?3)`).join(' UNION ALL '),
  ).bind(after, cutoff, limit).all<{ id: string }>();
  const ids = (rows.results ?? []).map((r) => r.id).sort().slice(0, limit);
  stats.candidates = ids.length;
  await settings?.put(SWEEP_CURSOR_KEY, JSON.stringify({ after: ids.length < limit ? '' : ids[ids.length - 1] }), { httpMetadata: { contentType: 'application/json' } });
  await dropForgottenProgress(env, now).catch((error) => logger.warn('[Uploads] Old upload progress not removed', { error: error instanceof Error ? error.message : String(error) }));

  const repository = new R2Repository<UploadVideo>(env.videos);
  for (const videoId of ids) {
    try {
      const object = await env.videos.get(videoId);
      if (!object) { stats.skipped++; continue; }
      const video = (await object.json()) as UploadVideo;
      if (isStoppedUpload(video)) { stats.skipped++; continue; }
      if (video.uploadStatus !== 'initiated' && video.uploadStatus !== 'uploading') { stats.skipped++; continue; }

      const upload = video.tusUpload;
      const ownTarget = upload?.target === 'r2';
      if (!upload || (!ownTarget && !upload.bunnyUploadUrl)) {
        if (ageMs(video.dateModified || video.dateCreated, now) < NEVER_STARTED_AFTER_MS) { stats.skipped++; continue; }
        let expired = false;
        let refund = false;
        const saved = await repository.updateObject(videoId, (fresh) => {
          expired = false;
          refund = false;
          if (isStoppedUpload(fresh) || (fresh.uploadStatus !== 'initiated' && fresh.uploadStatus !== 'uploading')) return false;
          if (fresh.tusUpload?.target === 'r2' || fresh.tusUpload?.bunnyUploadUrl) return false;
          if (ageMs(fresh.dateModified || fresh.dateCreated, now) < NEVER_STARTED_AFTER_MS) return false;
          // Its date stays, so the reaper removes it now
          fresh.uploadStatus = 'failed';
          delete fresh.uploadWatch;
          refund = claimSessionRefund(fresh, now.toISOString());
          expired = true;
          return true;
        });
        if (expired && saved) {
          stats.expired++;
          if (refund) await refundUploadSession(env.SEARCH_DB, await uploadSubjectOf(env, saved), saved.dateCreated, { source: 'sweep', nowMs: now.getTime() });
        } else {
          stats.skipped++;
        }
        continue;
      }

      let offset: number;
      if (ownTarget) {
        // Our own TUS target: the bytes stored in the originals bucket (lib/media/r2-tus.ts)
        try {
          offset = await r2UploadOffset(env as never, videoId, upload.sessionId);
        } catch {
          stats.skipped++; // bucket unavailable: next run
          continue;
        }
      } else {
        let res: Response;
        try {
          res = await doFetch(upload.bunnyUploadUrl, {
            method: 'HEAD',
            headers: { ...(await bunnyTusRequestHeaders(env, videoId, video as never)), 'Tus-Resumable': '1.0.0' },
          });
        } catch {
          stats.skipped++; // Bunny unreachable: next run
          continue;
        }
        if (isGoneStatus(res.status) && (await goOnInOwnStorage(env as never, videoId, upload.sessionId))) {
          offset = await r2UploadOffset(env as never, videoId, upload.sessionId);
        } else if (isGoneStatus(res.status)) {
          const r = await flagNeedsReupload(env, videoId, { reason: 'The upload stopped and the upload service no longer has its data. Upload the video file again.', source: 'sweep', now });
          if (r === 'flagged') stats.flagged++; else stats.skipped++;
          continue;
        } else if (!res.ok) {
          stats.skipped++;
          continue;
        } else {
          offset = Number(res.headers.get('Upload-Offset') ?? NaN);
        }
      }
      if (!Number.isFinite(offset)) { stats.skipped++; continue; }
      if (upload.fileSize > 0 && offset >= upload.fileSize) {
        if (await markUploadComplete(env, { videoId, userId: video.userId, fileSize: upload.fileSize, uploadKey: upload.sessionId })) stats.completed++;
        else stats.skipped++;
        continue;
      }

      stats.waiting++;
    } catch (error) {
      stats.errors++;
      logger.error('[Uploads] Stalled-upload sweep failed for a video', { videoId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (stats.flagged || stats.errors) logger.warn('[Uploads] Stalled-upload sweep', { ...stats });
  else logger.info('[Uploads] Stalled-upload sweep', { ...stats });
  return stats;
}
