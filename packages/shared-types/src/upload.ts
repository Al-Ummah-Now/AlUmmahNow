/**
 * Batch upload related types
 * These types are shared between frontend and backend
 */

import { VideoUploadMetadata, VideoCategory } from './video';

/**
 * Upload status for individual videos in a batch
 */
export type UploadStatus =
  | 'pending'      // In queue, not started
  | 'initiating'   // Getting TUS config from API
  | 'uploading'    // Active upload
  | 'paused'       // User paused
  | 'processing'   // Upload done, server processing
  | 'completed'    // Fully complete
  | 'failed'       // Failed (can retry)
  | 'cancelled';   // User cancelled

/**
 * What an upload that is on is doing: sending; waiting for internet; waiting its turn; or waiting
 * for the person to sign in. It goes on by itself from all of them (after the sign-in for the last).
 */
export type UploadPhase = 'sending' | 'waiting' | 'turn' | 'signin';

/** Why an upload stopped, when the person can be told the real reason */
export type UploadStopReason = 'plan' | 'large' | 'long' | 'deleted' | 'account' | 'terms' | 'gone';

export interface UploadStop {
  reason: UploadStopReason;
  /** When trying again makes sense (epoch ms) */
  retryAt?: number;
}

/** Time left, in the steps it is shown in ("about 3 hours left") */
export interface UploadTimeLeft {
  unit: 'soon' | 'minutes' | 'hours' | 'days';
  count: number;
}

/**
 * Individual upload queue item
 */
export interface UploadQueueItem {
  id: string;                    // Unique queue item ID
  file: File;                     // File object
  videoId?: string;               // Bunny.net video ID (after initiation)
  metadata: VideoUploadMetadata;  // Video metadata
  status: UploadStatus;           // Current status
  progress: number;               // 0-100
  error?: string;                 // Error message if failed
  retryCount: number;             // Number of retry attempts
  startedAt?: Date;               // Upload start time
  completedAt?: Date;             // Upload completion time
  speed?: number;                 // Current upload speed (bytes/sec)
  bytesUploaded: number;          // Bytes uploaded
  bytesTotal: number;             // Total file size
  reconnecting?: boolean;         // Retrying after a transient failure (progress kept)
  phase?: UploadPhase;            // While status is uploading (or pending without a video yet)
  bytesSaved?: number;            // Bytes the server confirmed
  timeLeft?: UploadTimeLeft | null; // Left out while it is not known
  goingOnFrom?: number;           // Percentage it goes on from, until the percentage moves again
  finishBy?: string;              // Last day to finish it ("2027-01-11"); absent when nothing is removed
  stop?: UploadStop;              // Why it failed, when there is a reason to tell
  alreadyUploaded?: boolean;      // Picked again after it was uploaded: shown as "already uploaded", nothing re-sent
}

/**
 * Upload queue state
 */
export interface UploadQueueState {
  items: Map<string, UploadQueueItem>;
  activeUploads: Set<string>;      // IDs of currently uploading items
  maxConcurrent: number;            // Max parallel uploads
  totalProgress: number;            // Overall progress 0-100
  isProcessing: boolean;            // Queue is active
  settings: QueueSettings;          // User preferences
}

/**
 * Queue settings and preferences
 */
export interface QueueSettings {
  autoProceed: boolean;             // Auto-start next after completion
  maxRetries: number;               // Max retry attempts
  concurrentUploads: number;        // 1-5 parallel uploads
  chunkSize: number;                // TUS chunk size
  preserveOnError: boolean;         // Keep failed uploads in queue
}

/**
 * Batch upload initiation request
 */
export interface BatchUploadInitiateRequest {
  videos: Array<{
    title: string;
    description?: string;
    fileSize: number;
    mimeType: string;
    isPublic: boolean;
    tags?: string;
  }>;
  sharedMetadata?: {
    channelId?: string;
    category?: VideoCategory;
    isPublic?: boolean;
  };
}

/**
 * Batch upload initiation response
 */
export interface BatchUploadInitiateResponse {
  success: boolean;
  result?: Array<{
    videoId: string;
    /** Session ID for the TUS proxy (send as `tusSessionId` upload metadata) */
    tusSessionId: string;
    expiresAt: string;
    chunkSize: number;
    /** The smallest piece the server takes (64 KiB when absent) */
    minChunkSize?: number;
    resumable: boolean;
    /** True when an unfinished upload of the same file (fingerprint) was reused */
    reused?: boolean;
    /** Proxy upload id of the reused video's earlier upload: resume at <tus endpoint>/<tusUploadId> */
    tusUploadId?: string;
    /** The file name and the SHA-256 of the first and last MiB that upload was sent with, when known */
    tusUploadFileName?: string;
    tusUploadFileHash?: string;
    /** The last day to finish it ("2027-01-11"), when it is removed otherwise */
    finishBy?: string;
  }>;
  error?: string;
}

/**
 * TUS upload configuration
 */
export interface TusConfig {
  /** TUS endpoint (the API's /api/videos/tus proxy) */
  tusEndpoint: string;
  /** Headers sent with every TUS request (e.g. Authorization) */
  tusHeaders: Record<string, string>;
  /** Extra upload metadata (e.g. tusSessionId, videoId) */
  metadata?: Record<string, string>;
  chunkSize: number;
  /** The smallest piece the server takes (64 KiB when absent) */
  minChunkSize?: number;
  expiresAt: string;
  /** Resume this existing proxy upload (from uploadResume) instead of creating one */
  uploadUrl?: string;
  /** SHA-256 of the file's first and last MiB: the server keeps it with the upload */
  fileHash?: string;
  /** The last day to finish it ("2027-01-11"), when it is removed otherwise */
  finishBy?: string;
}

/**
 * TUS callbacks for event handling
 */
export interface TusCallbacks {
  onError?: (id: string, error: Error) => void;
  onProgress?: (id: string, bytesUploaded: number, bytesTotal: number) => void;
  onSuccess?: (id: string) => void;
  onBeforeRequest?: (id: string, req: any) => void;
  /** True while retrying after a transient failure, false once bytes flow again */
  onReconnecting?: (id: string, reconnecting: boolean) => void;
  onPhase?: (id: string, phase: UploadPhase) => void;
  /** Bytes the server confirmed */
  onSaved?: (id: string, bytes: number) => void;
  /** It goes on from bytes the server already had */
  onGoingOn?: (id: string, bytes: number) => void;
  onTimeLeft?: (id: string, left: UploadTimeLeft | null) => void;
  onUploadUrl?: (id: string, url: string) => void;
}

/**
 * Device capabilities for optimization
 */
export interface DeviceCapabilities {
  isDesktop: boolean;
  isTablet: boolean;
  isMobile: boolean;
  hasWebWorker: boolean;
  cores: number;
}

/**
 * Batch upload configuration
 */
export interface BatchUploadConfig {
  // Limits
  maxFiles: number;              // Default: 15
  maxTotalSize: number;          // Default: 10GB
  maxConcurrent: number;         // Default: 3

  // Performance
  chunkSize: number;             // Default: 5MB
  retryDelays: number[];         // Default: [0, 3000, 5000, 10000]
  maxRetries: number;            // Default: 3

  // Features
  allowDuplicates: boolean;      // Default: false
  autoStart: boolean;            // Default: true
  preserveOnError: boolean;      // Default: true
  backgroundUpload: boolean;     // Default: false

  // UI
  layout: 'grid' | 'list';       // Default: 'list'
  showThumbnails: boolean;       // Default: true
  compactMode: boolean;          // Default: false
}

/**
 * Batch upload metrics for analytics
 */
export interface BatchUploadMetrics {
  // Performance metrics
  totalUploadsInitiated: number;
  totalUploadsCompleted: number;
  averageUploadTime: number;
  averageQueueSize: number;
  concurrentUploadAverage: number;

  // Error metrics
  failureRate: number;
  retrySuccessRate: number;
  commonErrorTypes: Record<string, number>;

  // User behavior
  averageFilesPerBatch: number;
  metadataMode: 'shared' | 'individual';
  abandonmentRate: number;

  // Resource usage
  peakMemoryUsage: number;
  averageBandwidthUtilization: number;
}
