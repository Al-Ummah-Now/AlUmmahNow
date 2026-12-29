import { TusConfig, TusCallbacks } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger-client';
import { fetchUploadAuthorization } from '@/lib/auth/client-token';
import { UploadLine, type LineState } from './line';
import { lineMemory } from './line-memory';
import {
  ResilientUpload,
  type ReauthoriseResult,
  apiUrlFromTusEndpoint,
  reportUploadFailure,
  requestUploadResume,
} from './resilient-tus';

export interface TusParallelManagerDeps {
  /** "Bearer <token>" for each request; force=true after a 401. null: signed out; throws when it cannot tell. */
  getAuthorization?: (force: boolean) => Promise<string | null>;
  /** uploadResume for a video (re-authorises the same Bunny video). */
  reauthorise?: (videoId: string, endpoint: string, authorization: string | null) => Promise<ReauthoriseResult>;
  /** Flags an upload that cannot finish (uploader + admin are told). */
  reportFailure?: (videoId: string, reason: string, endpoint: string, authorization: string | null) => Promise<unknown>;
  /** The line got slow, or good again */
  onLine?: (state: LineState) => void;
}

async function defaultReauthorise(videoId: string, endpoint: string, authorization: string | null): Promise<ReauthoriseResult> {
  return requestUploadResume(apiUrlFromTusEndpoint(endpoint), videoId, authorization ? { Authorization: authorization } : {});
}

async function defaultReportFailure(videoId: string, reason: string, endpoint: string, authorization: string | null): Promise<unknown> {
  return reportUploadFailure(apiUrlFromTusEndpoint(endpoint), videoId, authorization ? { Authorization: authorization } : {}, reason);
}

/**
 * Manages parallel TUS uploads with concurrency control. Each file is a
 * ResilientUpload: transient failures retry at the server's offset, so only a
 * truly failed file frees its slot, and the rest of the queue keeps going
 * around it. On a slow line one file is sent at a time: the later ones give
 * way (what arrived of them is kept) and take their turn.
 */
export class TusParallelManager {
  private uploads: Map<string, ResilientUpload> = new Map();
  private concurrentLimit: number;
  private active: Set<string> = new Set();
  private pendingQueue: string[] = [];
  private readonly callbacks = new Map<string, TusCallbacks>();
  private readonly line: UploadLine;
  private lineTimer: ReturnType<typeof setInterval> | null = null;
  private readonly getAuthorization: NonNullable<TusParallelManagerDeps['getAuthorization']>;
  private readonly reauthorise: NonNullable<TusParallelManagerDeps['reauthorise']>;
  private readonly reportFailure: NonNullable<TusParallelManagerDeps['reportFailure']>;

  constructor(concurrentLimit: number = 3, deps: TusParallelManagerDeps = {}) {
    this.concurrentLimit = Math.max(1, Math.min(5, concurrentLimit));
    this.getAuthorization = deps.getAuthorization ?? fetchUploadAuthorization;
    this.reauthorise = deps.reauthorise ?? defaultReauthorise;
    this.reportFailure = deps.reportFailure ?? defaultReportFailure;
    this.line = new UploadLine((state) => {
      this.applyLimit();
      deps.onLine?.(state);
    }, lineMemory().speed());
  }

  /**
   * Create a resilient TUS upload with callbacks
   */
  createUpload(
    id: string,
    file: File,
    config: TusConfig,
    callbacks: TusCallbacks
  ): ResilientUpload {
    const videoId = config.metadata?.videoId ?? '';
    const tusSessionId = config.metadata?.tusSessionId ?? '';
    const upload = new ResilientUpload({
      file,
      endpoint: config.tusEndpoint,
      videoId,
      tusSessionId,
      uploadUrl: config.uploadUrl,
      fileHash: config.fileHash,
      chunkSize: config.chunkSize || undefined,
      minChunkSize: config.minChunkSize,
      metadata: config.metadata,
      getAuthorization: (force) => this.getAuthorization(force),
      reauthorise: async (vid) => this.reauthorise(vid, config.tusEndpoint, await this.getAuthorization(false)),
      reportFailure: async (vid, reason) => this.reportFailure(vid, reason, config.tusEndpoint, await this.getAuthorization(false)),
      onProgress: (bytesUploaded, bytesTotal) => callbacks.onProgress?.(id, bytesUploaded, bytesTotal),
      onReconnecting: (reconnecting) => callbacks.onReconnecting?.(id, reconnecting),
      onState: (state) => callbacks.onPhase?.(id, state),
      onSaved: (bytes) => callbacks.onSaved?.(id, bytes),
      onGoingOn: (bytes) => callbacks.onGoingOn?.(id, bytes),
      onTimeLeft: (left) => callbacks.onTimeLeft?.(id, left),
      onUploadUrl: (url) => callbacks.onUploadUrl?.(id, url),
      line: this.line,
      onSuccess: () => {
        this.release(id);
        this.uploads.delete(id);
        this.callbacks.delete(id);
        callbacks.onSuccess?.(id);
      },
      onError: (error) => {
        this.release(id);
        callbacks.onError?.(id, error);
      },
    });

    this.uploads.set(id, upload);
    this.callbacks.set(id, callbacks);
    return upload;
  }

  /** Free an upload's slot and start the next queued one. */
  private release(id: string): void {
    if (this.active.delete(id)) this.processQueue();
    if (this.active.size === 0 && this.lineTimer) {
      clearInterval(this.lineTimer);
      this.lineTimer = null;
    }
  }

  private limit(): number {
    return this.line.current().oneAtATime ? 1 : this.concurrentLimit;
  }

  private watchLine(): void {
    this.lineTimer ??= setInterval(() => {
      this.line.tick(Date.now(), [...this.active].some((id) => !this.uploads.get(id)?.isReconnecting()));
    }, 1000);
  }

  /** The limit changed: the later uploads give way and wait at the front of the queue, or more of them start. */
  private applyLimit(): void {
    const overflow = [...this.active].slice(this.limit());
    for (const id of overflow) {
      void this.uploads.get(id)?.abort();
      this.active.delete(id);
      this.callbacks.get(id)?.onPhase?.(id, 'turn');
    }
    this.pendingQueue.unshift(...overflow);
    this.processQueue();
  }

  /**
   * Start an upload (respecting concurrency limits)
   */
  async start(id: string): Promise<void> {
    const upload = this.uploads.get(id);
    if (!upload) {
      throw new Error(`Upload with id ${id} not found`);
    }
    if (this.active.has(id)) return;

    if (this.active.size >= this.limit()) {
      if (!this.pendingQueue.includes(id)) {
        this.pendingQueue.push(id);
      }
      this.callbacks.get(id)?.onPhase?.(id, 'turn');
      return;
    }

    this.active.add(id);
    this.watchLine();
    this.callbacks.get(id)?.onPhase?.(id, 'sending');
    try {
      // Resumes this video's stored upload URL (reload / crash) or creates one
      await upload.start();
    } catch (error) {
      this.release(id);
      throw error;
    }
  }

  /**
   * Pause an upload
   */
  pause(id: string): void {
    const upload = this.uploads.get(id);
    if (upload) {
      void upload.abort();
      const queueIndex = this.pendingQueue.indexOf(id);
      if (queueIndex > -1) this.pendingQueue.splice(queueIndex, 1);
      this.release(id);
    }
  }

  /**
   * Resume a paused upload
   */
  async resume(id: string): Promise<void> {
    if (this.uploads.has(id)) {
      await this.start(id);
    }
  }

  /**
   * Cancel an upload and remove fingerprint
   */
  cancel(id: string): void {
    const upload = this.uploads.get(id);
    if (upload) {
      void upload.abort(true); // Remove fingerprint for resume
      this.uploads.delete(id);
      this.callbacks.delete(id);
      const queueIndex = this.pendingQueue.indexOf(id);
      if (queueIndex > -1) this.pendingQueue.splice(queueIndex, 1);
      this.release(id);
    }
  }

  /**
   * Process the pending queue
   */
  private processQueue(): void {
    while (this.pendingQueue.length > 0 && this.active.size < this.limit()) {
      const nextId = this.pendingQueue.shift();
      if (nextId) {
        this.start(nextId).catch(error => {
          logger.error(`Failed to start queued upload ${nextId}:`, error);
        });
      }
    }
  }

  /**
   * Get the number of active uploads
   */
  getActiveCount(): number {
    return this.active.size;
  }

  /**
   * Get the number of queued uploads
   */
  getQueuedCount(): number {
    return this.pendingQueue.length;
  }

  /**
   * Set concurrency limit (1-5)
   */
  setConcurrencyLimit(limit: number): void {
    this.concurrentLimit = Math.max(1, Math.min(5, limit));

    this.applyLimit();
  }

  /**
   * Get upload instance by ID
   */
  getUpload(id: string): ResilientUpload | undefined {
    return this.uploads.get(id);
  }

  /**
   * Check if an upload exists
   */
  hasUpload(id: string): boolean {
    return this.uploads.has(id);
  }

  /**
   * Clear all uploads
   */
  clearAll(): void {
    Array.from(this.uploads.keys()).forEach((id) => this.cancel(id));
    this.uploads.clear();
    this.callbacks.clear();
    this.pendingQueue = [];
    this.active.clear();
  }
}
