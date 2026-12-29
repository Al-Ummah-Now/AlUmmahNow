"use client";

import { useState, useCallback, useRef, useEffect } from 'react';
import { naturalCompare, UploadQueueItem, VideoUploadMetadata, fillTemplate, isolateText } from '@al-ummah/shared-types';
import { BatchUploadManager } from '@/lib/upload/BatchUploadManager';
import { UploadOptimizer } from '@/lib/upload/UploadOptimizer';
import { buildBatchUploadEntries, getTusProxyEndpoint } from '@/lib/upload/batch-entries';
import { requestUploadResume, type ReauthoriseResult } from '@/lib/upload/resilient-tus';
import { grantedUploadUrl } from '@/lib/upload/same-upload';
import { findRememberedUpload, forgetUpload, rememberUpload, updateRemembered, type UnfinishedUpload } from '@/lib/upload/resume-store';
import { isTransientStatus, retryWaitMs, waitForRetry } from '@/lib/upload/network-wake';
import { videoMimeTypeOf } from '@/lib/upload/video-formats';
import { tryFileFingerprint } from '@/lib/upload/fingerprint';
import type { BatchUploadEntry, UploadHold } from '@/lib/upload/BatchUploadManager';
import { hasActiveUploads } from '@/lib/upload/batch-status';
import { initiateBatchUpload, completeVideoUpload, getVideoUploadStatus, SIGNED_OUT_CODE } from '@/lib/api/upload-client';
import { useHoldReloadWhile } from '@/lib/version-skew/VersionSkewProvider';
import { fetchUploadAuthorization } from '@/lib/auth/client-token';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';
import { holdReload, recoverFromVersionSkew } from '@/lib/version-skew/recovery';
import { withoutErrorForwarding } from '@/lib/errors/reporter';
import { reportUploadError, uploadErrorMessage, type UploadErrorContext, type UploadStep } from '@/lib/upload/report-upload-error';
import { creatorRefusalMessage, stopOfRefusal } from '@/lib/upload/friendly-error';
import { measuredSeconds, type FileOverLimits } from '@/lib/upload/tier-limits';
import { markCreatorTermsRequired, refreshCreatorAccess } from '@/hooks/useCreatorAccess';
import { MAX_BATCH_FILES, planBatchSelection, remainingSlots } from '@/lib/upload/batch-selection';
import { useLanguage } from '@/hooks/useLanguage';


/** A chosen file; `rowId` once it is in the queue without a video (held). */
interface PendingFile {
  file: File;
  rowId?: string;
  /** It goes on into its video or not at all: a deleted video is said, never replaced by a new one */
  continues?: boolean;
}

/** A page that is sending says so this often, so no other tab touches its uploads. */
const SENDING_BEAT_MS = 30_000;
/** Paused uploads: how often the last day to finish them is asked again. */
const FINISH_BY_CHECK_MS = 3600_000;

interface UseBatchUploadOptions {
  userId?: string; // Optional - no longer needed for API calls
  channelId: string;
  sharedMetadata?: Partial<VideoUploadMetadata>;
  /**
   * The values each new file's video is created with (titles and the rest
   * set for all files on the upload page, lib/upload/set-values.ts). Files
   * without one get their file name as the title.
   */
  initiateValuesFor?: (files: File[]) => Array<Record<string, unknown> & { title: string }>;
  onUploadComplete?: (videoId: string) => void;
  onError?: (error: string) => void;
  /** The account tier's files per batch (#1429); the ceiling when not given */
  maxBatchFiles?: number;
}

export function useBatchUpload({
  userId: _userId, // Deprecated - no longer used
  channelId,
  sharedMetadata = {},
  initiateValuesFor,
  onUploadComplete,
  onError,
  maxBatchFiles = MAX_BATCH_FILES,
}: UseBatchUploadOptions) {
  const maxBatchRef = useRef(maxBatchFiles);
  maxBatchRef.current = maxBatchFiles;
  const initiateValuesRef = useRef(initiateValuesFor);
  useEffect(() => {
    initiateValuesRef.current = initiateValuesFor;
  }, [initiateValuesFor]);
  const { t, lang } = useLanguage();
  const [files, setFiles] = useState<UploadQueueItem[]>([]);
  const [overallProgress, setOverallProgress] = useState(0);
  const [isUploading, setIsUploading] = useState(false);
  const [isInitiating, setIsInitiating] = useState(false);
  // The internet is slow (told once it has been for a while)
  const [isSlow, setIsSlow] = useState(false);
  // A deploy while files are queued, uploading or paused must not reload the
  // page under them: the version-skew notice waits until the batch is over
  useHoldReloadWhile(isInitiating || isUploading || hasActiveUploads(files));

  const batchManagerRef = useRef<BatchUploadManager | null>(null);
  // Rows the plan deferred: they are asked for again by themselves when it allows (page kept open)
  const deferredTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const bringRef = useRef<((pending: PendingFile[]) => Promise<string[]>) | null>(null);
  // Ends every wait of this page when it is left
  const leftRef = useRef<AbortController | null>(null);
  useEffect(() => {
    leftRef.current = new AbortController();
    const timers = deferredTimersRef.current;
    return () => {
      leftRef.current?.abort();
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);
  const optimizerRef = useRef<UploadOptimizer | null>(null);

  // Keep latest values for the long-lived manager callbacks
  const channelIdRef = useRef(channelId);
  const onUploadCompleteRef = useRef(onUploadComplete);
  const onErrorRef = useRef(onError);
  const uploadFailedMessageRef = useRef(t.errors.uploadFailed);
  const langRef = useRef(lang);
  useEffect(() => {
    channelIdRef.current = channelId;
    onUploadCompleteRef.current = onUploadComplete;
    onErrorRef.current = onError;
    uploadFailedMessageRef.current = t.errors.uploadFailed;
    langRef.current = lang;
  }, [channelId, onUploadComplete, onError, t, lang]);

  /**
   * Every upload failure the user sees: reported to the admin Errors page
   * (step, file count and sizes, HTTP status), then shown as a friendly
   * message with the reference instead of the raw error.
   */
  /** Reports the failure; shows the friendly message with the reference unless `friendly` is null (report only). */
  const failUpload = useCallback((step: UploadStep, error: unknown, friendly: string | null, ctx: UploadErrorContext = {}) => {
    const ref = reportUploadError(step, error, ctx);
    withoutErrorForwarding(() => logger.error(`[useBatchUpload] ${step} failed`, { ref, videoId: ctx.videoId, status: ctx.status, error }));
    if (friendly !== null) onErrorRef.current?.(uploadErrorMessage(friendly, ref, langRef.current));
    return ref;
  }, []);

  const failUploadRef = useRef(failUpload);
  failUploadRef.current = failUpload;

  // Initialize managers
  useEffect(() => {
    if (!optimizerRef.current) {
      optimizerRef.current = new UploadOptimizer();
    }

    if (!batchManagerRef.current) {
      const concurrency = optimizerRef.current.getOptimalConcurrency();
      batchManagerRef.current = new BatchUploadManager(concurrency, {
        onSaved: (item, bytes) => updateRemembered(item.file, channelIdRef.current, { savedBytes: bytes, sendingAt: Date.now() }),
        onUploadUrl: (item, url) => updateRemembered(item.file, channelIdRef.current, { uploadUrl: url, sendingAt: Date.now() }),
      });

      // Subscribe to progress updates
      batchManagerRef.current.onProgressUpdate((progress) => {
        setOverallProgress(progress.overallProgress);
        setIsSlow(batchManagerRef.current!.isSlow());

        // Update file list from queue state
        const queueItems = Array.from(batchManagerRef.current!.getQueueState().values());
        setFiles(queueItems);
        // Once nothing is pending, uploading or paused the batch is over, so the
        // page shows its actions again (Start / Add Videos) instead of hiding them forever
        if (!hasActiveUploads(queueItems)) {
          setIsUploading(false);
        }
      });

      // A file's transfer failed for good (after the TUS client's own retries)
      batchManagerRef.current.onUploadError((item, error, step) => {
        const ref = failUpload(step, error, uploadFailedMessageRef.current, { file: item.file, videoId: item.videoId, bytesUploaded: item.bytesUploaded, attempt: item.retryCount });
        // The file's row shows the friendly message and reference, never the raw error
        item.error = uploadErrorMessage(uploadFailedMessageRef.current, ref, langRef.current);
      });

      // After TUS finishes, mark the upload complete so Bunny processing is
      // tracked (same step the single-upload flow performs).
      batchManagerRef.current.onUploadSuccess(async (item) => {
        if (!item.videoId) return;
        // Kept (not forgotten): picking this file again shows "already
        // uploaded" instead of creating a duplicate video
        rememberUpload(item.file, channelIdRef.current, item.videoId, undefined, undefined, { finished: true, sendingAt: 0 });
        // The TUS transfer is done but the item is not finished until complete answers
        const release = holdReload();
        try {
          const result = await completeVideoUpload(item.videoId, channelIdRef.current, item.file.size);
          if (!result.success) {
            // The bytes are at Bunny and the TUS proxy already moved the video
            // to processing (queued, with the processing-check loop behind it):
            // this call is only a backstop, so it is reported but the user is not shown an error
            failUpload('complete', result.error || 'Complete upload failed', null, {
              file: item.file, videoId: item.videoId, ...(result.status ? { status: result.status } : {}), ...(result.serverRef ? { serverRef: result.serverRef } : {}),
            });
            return;
          }
          logger.debug('[useBatchUpload] Upload completed', { videoId: item.videoId });
          onUploadCompleteRef.current?.(item.videoId);
        } catch (error) {
          if (recoverFromVersionSkew(error, 'batch-complete')) return;
          failUpload('complete', error, null, { file: item.file, videoId: item.videoId });
        } finally {
          release();
        }
      });
    }

    return () => {
      // Leaving the page pauses (keeps every upload resumable: picking the
      // same files again resumes them). Cancelling here terminated the uploads
      // at Bunny and threw away what was already uploaded.
      if (batchManagerRef.current) {
        batchManagerRef.current.pauseAll();
      }
    };
    // failUpload is stable (no dependencies), so this still runs once
  }, [failUpload]);

  // While this page sends, it says so (resume-store.ts); when it is left, its uploads may be listed at once
  useEffect(() => {
    const say = (sendingAt: number) => {
      for (const item of batchManagerRef.current?.getQueueState().values() ?? []) {
        if (!item.videoId || item.status === 'completed' || item.status === 'cancelled') continue;
        updateRemembered(item.file, channelIdRef.current, { sendingAt });
      }
    };
    const beat = setInterval(() => say(Date.now()), SENDING_BEAT_MS);
    const leave = () => say(0);
    window.addEventListener('pagehide', leave);
    return () => {
      clearInterval(beat);
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);

  // A paused upload is removed one day: every byte moved that day, so the newest one is asked for
  const pausedKey = files.filter((f) => f.status === 'paused' && f.videoId).map((f) => f.id).join(',');
  useEffect(() => {
    if (!pausedKey) return;
    const ask = async () => {
      for (const id of pausedKey.split(',')) {
        const item = batchManagerRef.current?.getQueueState().get(id);
        if (!item?.videoId || item.status !== 'paused') continue;
        const status = await getVideoUploadStatus(item.videoId, channelIdRef.current).catch(() => null);
        if (!status?.success || !status.result) continue;
        batchManagerRef.current?.setFinishBy(id, status.result.finishBy);
        updateRemembered(item.file, channelIdRef.current, { finishBy: status.result.finishBy });
      }
    };
    void ask();
    const timer = setInterval(() => void ask(), FINISH_BY_CHECK_MS);
    return () => clearInterval(timer);
  }, [pausedKey]);

  /**
   * Add files to the upload queue
   */
  const addFiles = useCallback(async (pickedFiles: File[]) => {
    if (!batchManagerRef.current || !optimizerRef.current) return;
    const empty = pickedFiles.find((file) => file.size === 0);
    if (empty) {
      onError?.(fillTemplate(lang, t.batch.errors.emptyFile, { filename: isolateText(empty.name) }));
      return;
    }
    // Natural file name order ("Lesson 2" before "Lesson 10"), not the order the OS handed them over in
    const selectedFiles = [...pickedFiles].sort((a, b) => naturalCompare(a.name, b.name, langRef.current === 'ar' ? 'ar' : 'en'));

    const manager = batchManagerRef.current;
    const syncFiles = () => setFiles(Array.from(manager.getQueueState().values()));

    // Finished rows (completed, cancelled) stay visible but never block a new
    // selection: files already uploaded here are marked "already uploaded",
    // files already queued are skipped, and only unfinished rows count
    // towards the files-per-batch limit (the tier's, at most 15).
    const queue = Array.from(manager.getQueueState().values());
    const plan = planBatchSelection(selectedFiles, queue);
    for (const rowId of plan.alreadyUploadedRowIds) manager.markAlreadyUploaded(rowId);
    // More than fit now: the first ones go in, and the person is told to add the others afterwards
    const slots = Math.min(remainingSlots(queue, maxBatchRef.current), optimizerRef.current.canHandleBatchUpload(plan.toAdd.length) ? MAX_BATCH_FILES : optimizerRef.current.getRecommendedBatchSize());
    if (plan.toAdd.length > slots) onError?.(t.uploadStatus.line.restLater);
    const toAdd = plan.toAdd.slice(0, slots);
    if (toAdd.length === 0) {
      syncFiles();
      return;
    }
    await bringRef.current?.(toAdd.map((file) => ({ file })));
  }, [onError, t, lang]);

  /**
   * One try to give the files their videos: the unfinished video of a file picked again, else a new one.
   * Says what holds them when the server could not be asked. `added`: the rows that have their video now.
   */
  const askForVideos = useCallback(async (pending: PendingFile[]): Promise<{ added: string[]; hold?: UploadHold; held?: PendingFile[] }> => {
    const manager = batchManagerRef.current!;
    const added: string[] = [];
    // Browser uploads go straight to the API TUS proxy with the user's token
    let authorization: string | null;
    try {
      authorization = await fetchUploadAuthorization();
    } catch {
      return { added, hold: { phase: 'waiting' }, held: pending };
    }
    if (!authorization) return { added, hold: { phase: 'signin' }, held: pending };
    const authHeaders = { Authorization: authorization };
    const apiUrl = getApiUrl();
    const endpoint = getTusProxyEndpoint(apiUrl);
    const chunkSize = optimizerRef.current!.getOptimalChunkSize();

    /** Into the queue as a new row, or into the row that waited for it. */
    const place = async (entries: { from: PendingFile; entry: BatchUploadEntry }[]) => {
      added.push(...(await manager.addVideos(entries.filter((e) => !e.from.rowId).map((e) => e.entry), sharedMetadata)));
      for (const { from, entry } of entries) {
        if (!from.rowId) continue;
        await manager.attachVideo(from.rowId, entry.videoId, entry.tusConfig);
        added.push(from.rowId);
      }
    };

    // A file picked again after a reload or a crash resumes its video (same upload, at its offset)
    // instead of becoming a new video.
    const resumed: { from: PendingFile; entry: BatchUploadEntry }[] = [];
    const fresh: PendingFile[] = [];
    const unanswered: PendingFile[] = [];
    for (const from of pending) {
      const { file } = from;
      const remembered = findRememberedUpload(file, channelId);
      if (!remembered) {
        fresh.push(from);
        continue;
      }
      let result: ReauthoriseResult;
      try {
        result = await requestUploadResume(apiUrl, remembered.videoId, authHeaders);
      } catch (error) {
        // Never a second video because the first one could not be asked for
        logger.warn('[useBatchUpload] Resume check failed; it is asked again', { videoId: remembered.videoId, error });
        unanswered.push(from);
        continue;
      }
      if (result.kind === 'grant') {
        const hash = (await tryFileFingerprint(file))?.hash;
        const uploadUrl = grantedUploadUrl(endpoint, result, { name: file.name, size: file.size, hash });
        rememberUpload(file, channelId, remembered.videoId, undefined, undefined, { ...(hash ? { hash } : {}), sendingAt: Date.now(), uploadUrl, ...(uploadUrl ? {} : { savedBytes: 0 }), finishBy: result.finishBy });
        resumed.push({
          from,
          entry: {
            file,
            videoId: remembered.videoId,
            tusConfig: {
              tusEndpoint: endpoint,
              tusHeaders: { Authorization: authorization },
              metadata: { tusSessionId: result.tusSessionId, videoId: remembered.videoId },
              chunkSize,
              minChunkSize: result.minChunkSize,
              expiresAt: '',
              uploadUrl,
              fileHash: hash,
              finishBy: result.finishBy,
            },
          },
        });
        continue;
      }
      if (result.kind === 'completed') {
        // Uploaded before (an earlier visit): a finished "already uploaded"
        // row with a link to the video, never a second video
        logger.debug('[useBatchUpload] File was already uploaded', { videoId: remembered.videoId });
        rememberUpload(file, channelId, remembered.videoId, undefined, undefined, { finished: true });
        if (from.rowId) manager.removeUpload(from.rowId);
        manager.addAlreadyUploaded(file, remembered.videoId, sharedMetadata);
        continue;
      }
      forgetUpload(file, channelId);
      if (from.continues) {
        holdRows([from], { stop: { reason: 'deleted' } });
        continue;
      }
      // The video is gone (deleted): a new upload
      fresh.push(from);
    }
    await place(resumed);
    const waiting = (held: PendingFile[], phase: 'waiting' | 'signin' = 'waiting') => (held.length ? { added, hold: { phase }, held } : { added });
    if (fresh.length === 0) return waiting(unanswered);

    // Fingerprints: the same file picked again (another tab or browser,
    // storage cleared) reuses its unfinished video instead of a new one
    const fingerprints = await Promise.all(fresh.map(({ file }) => tryFileFingerprint(file)));
    // Values set for all files on the page go in with the video's creation
    const values = initiateValuesRef.current?.(fresh.map(({ file }) => file)) ?? [];
    const titles = fresh.map(({ file }, index) => values[index]?.title || file.name.replace(/\.[^/.]+$/, ''));
    // Initiate batch upload with backend (one TUS proxy session per file)
    const initiated = await initiateBatchUpload(
      fresh.map(({ file }, index) => ({
        fileSize: file.size,
        // The length read on the page when the tier limits it, so the server checks it too
        ...(measuredSeconds(file) ? { durationSeconds: measuredSeconds(file) } : {}),
        mimeType: videoMimeTypeOf(file),
        isPublic: sharedMetadata.isPublic ?? true,
        description: sharedMetadata.description,
        tags: sharedMetadata.tags?.join(','),
        ...(values[index] ?? { title: titles[index] }),
        ...(fingerprints[index] ? { fingerprint: fingerprints[index] } : {}),
      })),
      channelId,
      {
        channelId,
        category: sharedMetadata.category,
        isPublic: sharedMetadata.isPublic,
      }
    );

    if (!initiated.success || !initiated.result) {
      if (initiated.code === SIGNED_OUT_CODE) return waiting([...unanswered, ...fresh], 'signin');
      const stop = stopOfRefusal(initiated);
      if (!stop && isTransientStatus(initiated.status) && fingerprints.every(Boolean)) return waiting([...unanswered, ...fresh]);
      // No tier, the plan or the Terms: the rows say it in the user's words (nothing for the Errors page)
      const refusal = creatorRefusalMessage(t, initiated, lang);
      if (!stop) {
        // Refused for a reason nobody planned for: the caller reports it
        throw Object.assign(new Error(initiated.error || 'Batch initiate failed'), { status: initiated.status, serverRef: initiated.serverRef, refusal, files: fresh });
      }
      logger.warn('[useBatchUpload] Batch refused', { code: initiated.code, retryAfter: initiated.retryAfter, count: fresh.length });
      if ((stop.reason === 'large' || stop.reason === 'long') && fresh.length > 1) {
        // One of them is too large or too long: each is asked for alone, so the others still go in
        const later: PendingFile[] = [...unanswered];
        for (const one of fresh) {
          const answer = await askForVideos([one]);
          added.push(...answer.added);
          if (answer.held && answer.hold) later.push(...answer.held);
        }
        return waiting(later);
      }
      if (initiated.code === 'uploads_by_invitation') void refreshCreatorAccess();
      if (initiated.code === 'terms_required') {
        markCreatorTermsRequired();
        if (refusal) onErrorRef.current?.(refusal);
      }
      holdRows(fresh, { stop });
      return waiting(unanswered);
    }

    // The plan takes only part of the batch now: the first files start, the
    // rest by themselves once it allows (page kept open)
    const started = fresh.slice(0, initiated.result.length);
    const later = fresh.slice(started.length);
    const entries = buildBatchUploadEntries({
      files: started.map(({ file }) => file),
      hashes: started.map((_, index) => fingerprints[index]?.hash),
      sessions: initiated.result,
      apiUrl,
      authorization,
      chunkSize,
    });
    entries.forEach((entry, index) => {
      rememberUpload(entry.file, channelId, entry.videoId, undefined, undefined, {
        hash: fingerprints[index]?.hash, title: titles[index], sendingAt: Date.now(), finishBy: entry.tusConfig.finishBy,
        ...(entry.tusConfig.uploadUrl ? { uploadUrl: entry.tusConfig.uploadUrl } : {}),
      });
    });
    await place(entries.map((entry, index) => ({ from: started[index], entry })));
    if (initiated.deferred && later.length > 0) {
      const waitSeconds = Math.max(1, initiated.deferred.retryAfter);
      logger.warn('[useBatchUpload] Batch partly deferred by the plan', { started: started.length, deferred: later.length, retryAfter: waitSeconds });
      holdRows(later, { stop: { reason: 'plan', retryAt: Date.now() + waitSeconds * 1000 } });
      const timer = setTimeout(() => {
        deferredTimersRef.current.delete(timer);
        const still = later.filter(({ rowId }) => rowId && manager.getQueueState().get(rowId)?.stop?.reason === 'plan');
        for (const { rowId } of still) manager.setHold(rowId!, { phase: 'turn' });
        if (still.length > 0) void bringRef.current?.(still);
      }, (waitSeconds + 2) * 1000);
      deferredTimersRef.current.add(timer);
    }
    return waiting(unanswered);

    function holdRows(held: PendingFile[], hold: UploadHold) {
      for (const from of held) {
        if (from.rowId) manager.setHold(from.rowId, hold);
        else from.rowId = manager.addHeld(from.file, sharedMetadata, hold);
      }
    }
  }, [channelId, sharedMetadata, t, lang]);

  /** Gives the files their videos, however long the internet is away. Returns the rows that have one. */
  const bringFiles = useCallback(async (pending: PendingFile[]): Promise<string[]> => {
    const manager = batchManagerRef.current;
    const left = leftRef.current;
    if (!manager || !left) return [];
    const syncFiles = () => setFiles(Array.from(manager.getQueueState().values()));
    const added: string[] = [];
    let open = pending;
    setIsInitiating(true);
    try {
      for (let tries = 0; ; tries++) {
        const answer = await askForVideos(open);
        added.push(...answer.added);
        syncFiles();
        const { hold, held } = answer;
        if (!hold || !held) return added;
        for (const from of held) {
          if (from.rowId) manager.setHold(from.rowId, hold);
          else from.rowId = manager.addHeld(from.file, sharedMetadata, hold);
        }
        // The page is usable while the rows wait: they can be removed, started or paused
        setIsInitiating(false);
        await waitForRetry(Math.max(1000, retryWaitMs(tries + 1)), left.signal);
        if (left.signal.aborted) return added;
        open = held.filter(({ rowId }) => {
          const row = manager.getQueueState().get(rowId!);
          return !!row && !row.videoId && row.status !== 'cancelled' && row.status !== 'failed';
        });
        if (open.length === 0) return added;
      }
    } catch (error) {
      syncFiles();
      // A deploy while the page was open: the version-skew notice reloads once
      // uploads are idle (picked files resume from the remembered uploads)
      if (recoverFromVersionSkew(error, 'batch-add')) return added;
      const { status, serverRef, refusal } = error as { status?: number; serverRef?: string; refusal?: string | null };
      if (refusal) onErrorRef.current?.(refusal);
      const ref = failUploadRef.current('initiate', error, refusal ? null : t.batch.errors.initiateFailed, {
        files: open.map(({ file }) => file), ...(status ? { status } : {}), ...(serverRef ? { serverRef } : {}),
      });
      for (const { rowId } of open) if (rowId) manager.failHeld(rowId, uploadErrorMessage(t.batch.errors.initiateFailed, ref, lang));
      return added;
    } finally {
      setIsInitiating(false);
    }
  }, [askForVideos, sharedMetadata, t, lang]);
  useEffect(() => {
    bringRef.current = bringFiles;
  }, [bringFiles]);

  /** The rows the tier does not take (too large, too long): they say so, and the others go in. */
  const addOverLimits = useCallback((over: FileOverLimits[]) => {
    for (const { file, reason } of over) batchManagerRef.current?.addHeld(file, sharedMetadata, { stop: { reason } });
  }, [sharedMetadata]);

  /** The same file was chosen again for an upload the closed page left: it goes on at once. */
  const continueUpload = useCallback(async (upload: UnfinishedUpload, file: File) => {
    // The file may have been renamed or moved: its upload follows it
    forgetUpload(upload, channelId);
    rememberUpload(file, channelId, upload.videoId, undefined, undefined, {
      hash: upload.hash, title: upload.title, uploadUrl: upload.uploadUrl, savedBytes: upload.savedBytes, finishBy: upload.finishBy, sendingAt: Date.now(),
    });
    const manager = batchManagerRef.current;
    if (!manager) return;
    // Its row is there and started from the first moment: it goes on when the server answers
    const rowId = manager.addHeld(file, { ...sharedMetadata, ...(upload.title ? { title: upload.title } : {}) }, { phase: 'turn' });
    setIsUploading(true);
    await manager.startUpload(rowId);
    await bringRef.current?.([{ file, rowId, continues: true }]);
    if (!hasActiveUploads(Array.from(batchManagerRef.current?.getQueueState().values() ?? []))) setIsUploading(false);
  }, [channelId, sharedMetadata]);

  /** Asks again for the videos of held rows. */
  const askAgain = useCallback(async (ids: string[]) => {
    const manager = batchManagerRef.current;
    if (!manager || ids.length === 0) return;
    const rows = manager.getQueueState();
    const pending = ids.flatMap((rowId) => {
      const row = rows.get(rowId);
      return row && !row.videoId ? [{ file: row.file, rowId }] : [];
    });
    for (const { rowId } of pending) manager.setHold(rowId, { phase: 'turn' });
    if (pending.length > 0) {
      setIsUploading(true);
      await bringRef.current?.(pending);
      if (!hasActiveUploads(Array.from(manager.getQueueState().values()))) setIsUploading(false);
    }
  }, []);

  /** The Terms were accepted on this page: the files they refused are asked for again. */
  const addRefusedFiles = useCallback(async () => {
    const refused = Array.from(batchManagerRef.current?.getQueueState().values() ?? []).filter((row) => row.stop?.reason === 'terms');
    await askAgain(refused.map((row) => row.id));
  }, [askAgain]);

  /** Put the queue in this order (row ids); uploads and batch playlist adds follow it. */
  const reorderQueue = useCallback((ids: string[]) => {
    if (!batchManagerRef.current) return;
    batchManagerRef.current.reorder(ids);
    setFiles(Array.from(batchManagerRef.current.getQueueState().values()));
  }, []);

  /**
   * Remove a file from the queue
   */
  const removeFile = useCallback((fileId: string) => {
    if (!batchManagerRef.current) return;

    const item = files.find(f => f.id === fileId);
    if (item && item.status !== 'uploading') {
      // A finished file stays remembered: picking it again says "already uploaded"
      if (item.status !== 'completed') forgetUpload(item.file, channelIdRef.current);
      // removeUpload drops it from the manager's queue too; cancelUpload only
      // marked it cancelled, so the removed file came back on the next update
      batchManagerRef.current.removeUpload(fileId);
      setFiles(Array.from(batchManagerRef.current.getQueueState().values()));
    }
  }, [files]);

  /**
   * Start all uploads in the queue
   */
  const startUpload = useCallback(async () => {
    if (!batchManagerRef.current) return;

    setIsUploading(true);
    try {
      await batchManagerRef.current.startUploads();
      if (!hasActiveUploads(Array.from(batchManagerRef.current.getQueueState().values()))) {
        setIsUploading(false);
      }
    } catch (error) {
      // Never leave the actions hidden after a failed start
      if (batchManagerRef.current && !hasActiveUploads(Array.from(batchManagerRef.current.getQueueState().values()))) {
        setIsUploading(false);
      }
      if (recoverFromVersionSkew(error, 'batch-start')) return;
      failUpload('start', error, uploadFailedMessageRef.current, {
        files: Array.from(batchManagerRef.current?.getQueueState().values() ?? []).map((i) => i.file),
      });
    }
  }, [failUpload]);

  /**
   * Pause a single upload
   */
  const pauseUpload = useCallback(async (fileId: string) => {
    if (!batchManagerRef.current) return;

    try {
      await batchManagerRef.current.pauseUpload(fileId);
    } catch (error) {
      logger.error('Failed to pause upload:', error);
    }
  }, []);

  /**
   * Resume a paused upload
   */
  const resumeUpload = useCallback(async (fileId: string) => {
    if (!batchManagerRef.current) return;

    try {
      await batchManagerRef.current.resumeUpload(fileId);
    } catch (error) {
      logger.error('Failed to resume upload:', error);
    }
  }, []);

  /**
   * Cancel a single upload
   */
  const cancelUpload = useCallback(async (fileId: string) => {
    if (!batchManagerRef.current) return;

    try {
      const item = batchManagerRef.current.getQueueState().get(fileId);
      if (item) forgetUpload(item.file, channelIdRef.current);
      await batchManagerRef.current.cancelUpload(fileId);
    } catch (error) {
      logger.error('Failed to cancel upload:', error);
    }
  }, []);

  /**
   * Retry a failed upload
   */
  const retryUpload = useCallback(async (fileId: string) => {
    if (!batchManagerRef.current) return;

    try {
      if (!batchManagerRef.current.getQueueState().get(fileId)?.videoId) await askAgain([fileId]);
      else await batchManagerRef.current.retryUpload(fileId);
    } catch (error) {
      const item = batchManagerRef.current?.getQueueState().get(fileId);
      failUpload('retry', error, uploadFailedMessageRef.current, item ? { file: item.file, videoId: item.videoId } : {});
    }
  }, [failUpload, askAgain]);

  /**
   * Pause all uploads
   */
  const pauseAll = useCallback(() => {
    if (!batchManagerRef.current) return;
    batchManagerRef.current.pauseAll();
  }, []);

  /**
   * Resume all paused uploads
   */
  const resumeAll = useCallback(async () => {
    if (!batchManagerRef.current) return;

    try {
      await batchManagerRef.current.resumeAll();
    } catch (error) {
      logger.error('Failed to resume all uploads:', error);
    }
  }, []);

  /**
   * Cancel all uploads
   */
  const cancelAll = useCallback(() => {
    if (!batchManagerRef.current) return;

    for (const item of batchManagerRef.current.getQueueState().values()) {
      if (item.status === 'uploading' || item.status === 'pending' || item.status === 'paused') forgetUpload(item.file, channelIdRef.current);
    }
    batchManagerRef.current.cancelAll();
    setIsUploading(false);

    // Update local state
    const queueState = batchManagerRef.current.getQueueState();
    setFiles(Array.from(queueState.values()));
  }, []);

  /**
   * Remove completed and cancelled rows ("Clear finished")
   */
  const clearFinished = useCallback(() => {
    if (!batchManagerRef.current) return;
    batchManagerRef.current.clearFinished();
    const items = Array.from(batchManagerRef.current.getQueueState().values());
    setFiles(items);
    if (items.length === 0) setOverallProgress(0);
  }, []);

  /**
   * Clear the entire queue
   */
  const clearQueue = useCallback(() => {
    if (!batchManagerRef.current) return;

    batchManagerRef.current.clearQueue();
    setFiles([]);
    setOverallProgress(0);
    setIsUploading(false);
  }, []);

  return {
    files,
    overallProgress,
    isUploading,
    isInitiating,
    isSlow,
    addFiles,
    addOverLimits,
    continueUpload,
    removeFile,
    startUpload,
    pauseUpload,
    resumeUpload,
    cancelUpload,
    retryUpload,
    pauseAll,
    resumeAll,
    cancelAll,
    addRefusedFiles,
    clearQueue,
    clearFinished,
    reorderQueue,
  };
}
