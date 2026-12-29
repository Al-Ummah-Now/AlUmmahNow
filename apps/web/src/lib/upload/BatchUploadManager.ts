import {
  UploadPhase,
  UploadQueueItem,
  UploadStatus,
  UploadStop,
  TusConfig,
  TusCallbacks,
  VideoUploadMetadata,
} from '@al-ummah/shared-types';
import { TusParallelManager } from './TusParallelManager';
import { UploadOptimizer } from './UploadOptimizer';
import { UploadStopped } from './resilient-tus';
import { logger } from '@/lib/logger-client';


/**
 * Batch progress state
 */
export interface BatchProgress {
  total: number;
  completed: number;
  failed: number;
  uploading: number;
  pending: number;
  cancelled: number;
  overallProgress: number;
  totalBytes: number;
  uploadedBytes: number;
  uploadSpeed: number;
  eta: number;
}

/**
 * Status change callback
 */
export type StatusChangeCallback = (status: UploadStatus) => void;

/**
 * Progress update callback
 */
export type ProgressCallback = (progress: BatchProgress) => void;

/**
 * Called once a file has been fully uploaded through TUS
 */
export type UploadSuccessCallback = (item: UploadQueueItem) => void;
/** A file failed for good: step is where (start, retry, or the TUS transfer itself). */
export type UploadErrorCallback = (item: UploadQueueItem, error: unknown, step: 'start' | 'retry' | 'tus') => void;

/**
 * A file paired with the video record and TUS config created for it by the API
 */
export interface BatchUploadEntry {
  file: File;
  videoId: string;
  tusConfig: TusConfig;
}

/** Why a file has no video yet: something it waits for, or a refusal */
export type UploadHold = { phase: UploadPhase } | { stop: UploadStop };

/** Tells what an upload saved on the server, so the page finds it again after it was closed. */
export interface UploadSavedCallbacks {
  onSaved?: (item: UploadQueueItem, bytes: number) => void;
  onUploadUrl?: (item: UploadQueueItem, url: string) => void;
}

const STOP_OF = { deleted: 'deleted', long: 'long', account: 'account', file: 'gone' } as const;

/**
 * Manages batch video uploads with parallel upload support
 */
export class BatchUploadManager {
  private tusManager: TusParallelManager;
  private optimizer: UploadOptimizer;
  private queue: Map<string, UploadQueueItem>;
  private statusCallbacks: Map<string, Set<StatusChangeCallback>>;
  private progressCallbacks: Set<ProgressCallback>;
  private successCallbacks: Set<UploadSuccessCallback> = new Set();
  private errorCallbacks: Set<UploadErrorCallback> = new Set();
  private uploadSpeeds: Map<string, number[]>; // Track upload speeds for ETA

  private slow = false;

  constructor(concurrentLimit: number = 3, private readonly saved: UploadSavedCallbacks = {}) {
    this.tusManager = new TusParallelManager(concurrentLimit, {
      onLine: (state) => {
        this.slow = state.slow;
        this.notifyProgressUpdate();
      },
    });
    this.optimizer = new UploadOptimizer();
    this.queue = new Map();
    this.statusCallbacks = new Map();
    this.progressCallbacks = new Set();
    this.uploadSpeeds = new Map();

    // Use optimizer to set optimal concurrency
    const optimalConcurrency = this.optimizer.getOptimalConcurrency();
    this.tusManager.setConcurrencyLimit(optimalConcurrency);
  }

  /** The person's internet is slow (told once it has been for a while) */
  isSlow(): boolean {
    return this.slow;
  }

  /**
   * Files without a video yet: the server could not be asked (no internet, signed out) or said no.
   * Their rows show why; `attachVideo` turns one into an upload.
   */
  addHeld(file: File, sharedMetadata: Partial<VideoUploadMetadata>, hold: UploadHold): string {
    const id = this.generateId();
    this.queue.set(id, {
      ...this.rowOf(id, file, sharedMetadata),
      ...('stop' in hold ? { status: 'failed' as const, stop: hold.stop } : { phase: hold.phase }),
    });
    this.notifyProgressUpdate();
    return id;
  }

  setHold(id: string, hold: UploadHold): void {
    const item = this.queue.get(id);
    if (!item || item.videoId) return;
    if ('stop' in hold) {
      item.stop = hold.stop;
      item.phase = undefined;
      this.updateStatus(id, 'failed');
    } else {
      // Asked again after a refusal: it starts by itself once it has its video
      if (item.status === 'failed') {
        item.stop = undefined;
        item.error = undefined;
        this.updateStatus(id, 'uploading');
      }
      item.phase = hold.phase;
    }
    this.notifyProgressUpdate();
  }

  /** The held row has its video now. It starts when it was started (or added to a running queue) while it was held. */
  async attachVideo(id: string, videoId: string, tusConfig: TusConfig): Promise<void> {
    const item = this.queue.get(id);
    if (!item) return;
    item.videoId = videoId;
    item.phase = undefined;
    item.stop = undefined;
    item.finishBy = tusConfig.finishBy;
    this.tusManager.createUpload(id, item.file, tusConfig, this.createCallbacks(id));
    if (item.status === 'uploading') await this.startRow(id, 'start');
    this.notifyProgressUpdate();
  }

  /** Starts one row (a file chosen again for an unfinished upload goes on at once). */
  async startUpload(id: string): Promise<void> {
    if (this.queue.get(id)?.status === 'pending') await this.startRow(id, 'start');
    this.notifyProgressUpdate();
  }

  private async startRow(id: string, step: 'start' | 'retry'): Promise<void> {
    const item = this.queue.get(id);
    if (!item) return;
    // Marked first: starting may tell at once that it waits its turn
    this.updateStatus(id, 'uploading');
    // A held row has no video yet: it starts when it gets one
    if (!this.tusManager.hasUpload(id)) return;
    try {
      await this.tusManager.start(id);
    } catch (error) {
      item.error = error instanceof Error ? error.message : 'Upload failed';
      this.updateStatus(id, 'failed');
      this.notifyError(item, error, step);
    }
  }

  private rowOf(id: string, file: File, sharedMetadata: Partial<VideoUploadMetadata>): UploadQueueItem {
    return {
      id,
      file,
      metadata: { title: file.name, ...sharedMetadata } as VideoUploadMetadata,
      status: 'pending',
      progress: 0,
      bytesUploaded: 0,
      bytesTotal: file.size,
      retryCount: 0,
    };
  }

  /** A held file the server would not take, for no reason the person can be told. */
  failHeld(id: string, message: string): void {
    const item = this.queue.get(id);
    if (!item || item.videoId) return;
    item.phase = undefined;
    item.error = message;
    this.updateStatus(id, 'failed');
    this.notifyProgressUpdate();
  }

  /**
   * Add videos to the upload queue
   */
  async addVideos(
    entries: BatchUploadEntry[],
    sharedMetadata: Partial<VideoUploadMetadata>
  ): Promise<string[]> {
    const ids: string[] = [];
    // Every picked file may already be uploaded or queued: nothing to add
    if (entries.length === 0) return ids;
    for (const config of entries) {
      const { file } = config;
      const id = this.generateId();

      const queueItem: UploadQueueItem = {
        ...this.rowOf(id, file, sharedMetadata),
        videoId: config.videoId,
        ...(config.tusConfig.finishBy ? { finishBy: config.tusConfig.finishBy } : {}),
      };
      ids.push(id);

      this.queue.set(id, queueItem);

      // Create TUS upload
      this.tusManager.createUpload(
        id,
        file,
        config.tusConfig,
        this.createCallbacks(id)
      );
    }

    this.notifyProgressUpdate();
    return ids;
  }

  /**
   * Show a file picked again after it was uploaded as "already uploaded"
   * (its existing row, or a new finished row when it was uploaded before a
   * reload). Nothing is uploaded and no video is created.
   */
  markAlreadyUploaded(rowId: string): void {
    const item = this.queue.get(rowId);
    if (!item) return;
    item.alreadyUploaded = true;
    this.queue.set(rowId, item);
    this.notifyProgressUpdate();
  }

  addAlreadyUploaded(file: File, videoId: string, sharedMetadata: Partial<VideoUploadMetadata>): string {
    const id = this.generateId();
    this.queue.set(id, {
      id,
      file,
      videoId,
      metadata: { title: file.name, ...sharedMetadata } as VideoUploadMetadata,
      status: 'completed',
      progress: 100,
      bytesUploaded: file.size,
      bytesTotal: file.size,
      retryCount: 0,
      alreadyUploaded: true,
      completedAt: new Date(),
    });
    this.notifyProgressUpdate();
    return id;
  }

  /**
   * Remove completed and cancelled rows ("Clear finished"). Pending, running,
   * paused and failed rows stay.
   */
  clearFinished(): void {
    let removed = false;
    for (const [id, item] of this.queue.entries()) {
      if (item.status === 'completed' || item.status === 'cancelled') {
        this.tusManager.cancel(id);
        this.queue.delete(id);
        this.statusCallbacks.delete(id);
        this.uploadSpeeds.delete(id);
        removed = true;
      }
    }
    if (removed) this.notifyProgressUpdate();
  }

  /**
   * Put the queue in this order (ids first, any others after, as they were).
   * Uploads start in queue order, so this is also the upload order.
   */
  reorder(ids: readonly string[]): void {
    const next = new Map<string, UploadQueueItem>();
    for (const id of ids) {
      const item = this.queue.get(id);
      if (item) next.set(id, item);
    }
    for (const [id, item] of this.queue) if (!next.has(id)) next.set(id, item);
    this.queue = next;
    this.notifyProgressUpdate();
  }

  /**
   * Start all uploads in the queue
   */
  async startUploads(): Promise<void> {
    const pendingUploads = Array.from(this.queue.values()).filter(
      (item) => item.status === 'pending'
    );

    for (const item of pendingUploads) await this.startRow(item.id, 'start');
    this.notifyProgressUpdate();
  }

  /**
   * Pause an upload
   */
  async pauseUpload(videoId: string): Promise<void> {
    this.tusManager.pause(videoId);
    this.updateStatus(videoId, 'paused');
    this.notifyProgressUpdate();
  }

  /**
   * Resume a paused upload
   */
  async resumeUpload(videoId: string): Promise<void> {
    await this.startRow(videoId, 'start');
    this.notifyProgressUpdate();
  }

  /**
   * Cancel an upload
   */
  async cancelUpload(videoId: string): Promise<void> {
    this.tusManager.cancel(videoId);
    this.updateStatus(videoId, 'cancelled');
    this.notifyProgressUpdate();
  }

  /**
   * Remove an upload from the queue entirely (cancelling it first). Unlike
   * cancelUpload, the item does not come back in later queue snapshots.
   */
  removeUpload(videoId: string): void {
    if (!this.queue.has(videoId)) return;
    this.tusManager.cancel(videoId);
    this.queue.delete(videoId);
    this.statusCallbacks.delete(videoId);
    this.uploadSpeeds.delete(videoId);
    this.notifyProgressUpdate();
  }

  /**
   * Retry a failed upload. It resumes at the server's offset (same video, same
   * upload), so the progress bar keeps what was already uploaded.
   */
  async retryUpload(videoId: string): Promise<void> {
    const item = this.queue.get(videoId);
    if (!item) return;

    item.retryCount++;
    item.error = undefined;
    item.stop = undefined;
    item.reconnecting = false;
    await this.startRow(videoId, 'retry');
    this.notifyProgressUpdate();
  }

  /**
   * Pause all uploads
   */
  pauseAll(): void {
    for (const [id, item] of this.queue.entries()) {
      if (item.status === 'uploading') {
        this.tusManager.pause(id);
        this.updateStatus(id, 'paused');
      }
    }
    this.notifyProgressUpdate();
  }

  /**
   * Resume all paused uploads
   */
  async resumeAll(): Promise<void> {
    for (const [id, item] of this.queue.entries()) {
      if (item.status === 'paused') {
        await this.startRow(id, 'start');
      }
    }
  }

  /**
   * Cancel all uploads
   */
  cancelAll(): void {
    for (const [id, item] of this.queue.entries()) {
      if (item.status === 'uploading' || item.status === 'pending' || item.status === 'paused') {
        this.tusManager.cancel(id);
        this.updateStatus(id, 'cancelled');
      }
    }
  }

  /**
   * Get overall batch progress
   */
  getProgress(): BatchProgress {
    const items = Array.from(this.queue.values());
    const completed = items.filter((i) => i.status === 'completed').length;
    const failed = items.filter((i) => i.status === 'failed').length;
    const uploading = items.filter((i) => i.status === 'uploading').length;
    const pending = items.filter((i) => i.status === 'pending').length;
    const cancelled = items.filter((i) => i.status === 'cancelled').length;

    const totalBytes = items.reduce((sum, i) => sum + i.bytesTotal, 0);
    const uploadedBytes = items.reduce((sum, i) => sum + i.bytesUploaded, 0);
    const overallProgress = totalBytes > 0 ? (uploadedBytes / totalBytes) * 100 : 0;

    // Calculate average upload speed
    const speeds = Array.from(this.uploadSpeeds.values()).flat();
    const uploadSpeed = speeds.length > 0
      ? speeds.reduce((sum, s) => sum + s, 0) / speeds.length
      : 0;

    // Calculate ETA based on remaining bytes and average speed
    const remainingBytes = totalBytes - uploadedBytes;
    const eta = uploadSpeed > 0 ? remainingBytes / uploadSpeed : 0;

    return {
      total: items.length,
      completed,
      failed,
      uploading,
      pending,
      cancelled,
      overallProgress,
      totalBytes,
      uploadedBytes,
      uploadSpeed,
      eta,
    };
  }

  /**
   * Register a progress update callback
   */
  onProgressUpdate(callback: ProgressCallback): () => void {
    this.progressCallbacks.add(callback);
    // Return unsubscribe function
    return () => {
      this.progressCallbacks.delete(callback);
    };
  }

  /**
   * Register a callback fired when a file finishes uploading
   */
  onUploadSuccess(callback: UploadSuccessCallback): () => void {
    this.successCallbacks.add(callback);
    return () => {
      this.successCallbacks.delete(callback);
    };
  }

  /**
   * Register a callback fired when a file fails (useBatchUpload reports it to
   * the admin Errors page and shows the user a message with its reference).
   * Without a callback the failure is still logged, which reports it too.
   */
  onUploadError(callback: UploadErrorCallback): () => void {
    this.errorCallbacks.add(callback);
    return () => {
      this.errorCallbacks.delete(callback);
    };
  }

  private notifyError(item: UploadQueueItem | undefined, error: unknown, step: 'start' | 'retry' | 'tus'): void {
    if (!item || this.errorCallbacks.size === 0) {
      logger.error(`[BatchUploadManager] Upload ${step} failed`, { id: item?.id, error });
      return;
    }
    this.errorCallbacks.forEach((callback) => {
      try {
        callback(item, error, step);
      } catch (callbackError) {
        logger.error('[BatchUploadManager] Upload error callback failed', { id: item.id, error: callbackError });
      }
    });
  }

  /**
   * Register a status change callback for a specific video
   */
  onStatusChange(videoId: string, callback: StatusChangeCallback): () => void {
    if (!this.statusCallbacks.has(videoId)) {
      this.statusCallbacks.set(videoId, new Set());
    }
    this.statusCallbacks.get(videoId)!.add(callback);

    // Return unsubscribe function
    return () => {
      const callbacks = this.statusCallbacks.get(videoId);
      if (callbacks) {
        callbacks.delete(callback);
        if (callbacks.size === 0) {
          this.statusCallbacks.delete(videoId);
        }
      }
    };
  }

  /**
   * Get queue state for persistence
   */
  getQueueState(): Map<string, UploadQueueItem> {
    return new Map(this.queue);
  }

  /** The newest last day to finish an upload, as the server told it (none: nothing is removed). */
  setFinishBy(id: string, finishBy: string | undefined): void {
    const item = this.queue.get(id);
    if (!item || item.finishBy === finishBy) return;
    item.finishBy = finishBy;
    this.notifyProgressUpdate();
  }

  /**
   * Set concurrency limit
   */
  setConcurrency(limit: number): void {
    this.tusManager.setConcurrencyLimit(limit);
  }

  /**
   * Clear all uploads from queue
   */
  clearQueue(): void {
    this.tusManager.clearAll();
    this.queue.clear();
    this.statusCallbacks.clear();
    this.uploadSpeeds.clear();
    this.notifyProgressUpdate();
  }

  /**
   * Create TUS callbacks for an upload
   */
  private createCallbacks(id: string): TusCallbacks {
    let lastUpdate = Date.now();
    let lastBytes = 0;

    return {
      onProgress: (_, bytesUploaded, bytesTotal) => {
        const item = this.queue.get(id);
        if (!item) return;

        item.bytesUploaded = bytesUploaded;
        item.progress = (bytesUploaded / bytesTotal) * 100;
        // "Going on from 42%" stays until the percentage moves
        if (item.goingOnFrom !== undefined && Math.floor(item.progress) > item.goingOnFrom) item.goingOnFrom = undefined;

        // Calculate upload speed
        const now = Date.now();
        const timeDelta = (now - lastUpdate) / 1000; // Convert to seconds
        if (timeDelta > 0.5) { // Update every 500ms
          const bytesDelta = bytesUploaded - lastBytes;
          const speed = bytesDelta / timeDelta;

          if (!this.uploadSpeeds.has(id)) {
            this.uploadSpeeds.set(id, []);
          }
          const speeds = this.uploadSpeeds.get(id)!;
          speeds.push(speed);
          // Keep only last 10 measurements
          if (speeds.length > 10) {
            speeds.shift();
          }

          lastUpdate = now;
          lastBytes = bytesUploaded;
        }

        // Update bandwidth monitor for optimizer
        this.optimizer.updateBandwidth(bytesUploaded);

        this.queue.set(id, item);
        this.notifyProgressUpdate();
      },

      onReconnecting: (_, reconnecting) => {
        const item = this.queue.get(id);
        if (!item || item.reconnecting === reconnecting) return;
        item.reconnecting = reconnecting;
        this.queue.set(id, item);
        this.notifyProgressUpdate();
      },

      onPhase: (_, phase) => {
        const item = this.queue.get(id);
        if (!item || item.phase === phase) return;
        item.phase = phase;
        this.notifyProgressUpdate();
      },

      onSaved: (_, bytes) => {
        const item = this.queue.get(id);
        if (!item) return;
        item.bytesSaved = bytes;
        this.saved.onSaved?.(item, bytes);
      },

      onUploadUrl: (_, url) => {
        const item = this.queue.get(id);
        if (item) this.saved.onUploadUrl?.(item, url);
      },

      onGoingOn: (_, bytes) => {
        const item = this.queue.get(id);
        if (!item) return;
        const percent = Math.floor((bytes / item.bytesTotal) * 100);
        item.goingOnFrom = percent > 0 ? percent : undefined;
        this.notifyProgressUpdate();
      },

      onTimeLeft: (_, left) => {
        const item = this.queue.get(id);
        if (!item) return;
        item.timeLeft = left;
        this.notifyProgressUpdate();
      },

      onSuccess: () => {
        this.updateStatus(id, 'completed');
        const item = this.queue.get(id);
        if (item) {
          item.reconnecting = false;
          item.phase = undefined;
          item.finishBy = undefined;
          item.completedAt = new Date();
          item.progress = 100;
          item.bytesUploaded = item.bytesTotal;
          this.queue.set(id, item);
          this.successCallbacks.forEach((callback) => {
            try {
              callback(item);
            } catch (error) {
              logger.error('[BatchUploadManager] Upload success callback failed', { id, error });
            }
          });
        }
        this.notifyProgressUpdate();
      },

      onError: (_, error) => {
        const item = this.queue.get(id);
        if (!item) return;

        // The raw text is reported (notifyError); the row shows a friendly message
        item.error = error.message;
        item.reconnecting = false;
        item.phase = undefined;
        if (error instanceof UploadStopped) item.stop = { reason: STOP_OF[error.reason] };
        this.updateStatus(id, 'failed');
        this.queue.set(id, item);
        // An answer the row explains is nothing for the Errors page. Otherwise before the update,
        // so the row shows the friendly message the callback sets
        if (!item.stop) this.notifyError(item, error, 'tus');
        this.notifyProgressUpdate();
      },
    };
  }

  /**
   * Update upload status and notify callbacks
   */
  private updateStatus(videoId: string, status: UploadStatus): void {
    const item = this.queue.get(videoId);
    if (!item) return;

    item.status = status;
    this.queue.set(videoId, item);

    // Notify status callbacks
    const callbacks = this.statusCallbacks.get(videoId);
    if (callbacks) {
      callbacks.forEach((callback) => callback(status));
    }
  }

  /**
   * Notify all progress callbacks
   */
  private notifyProgressUpdate(): void {
    const progress = this.getProgress();
    this.progressCallbacks.forEach((callback) => callback(progress));
  }

  /**
   * Generate unique ID
   */
  private generateId(): string {
    return `upload-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }
}
