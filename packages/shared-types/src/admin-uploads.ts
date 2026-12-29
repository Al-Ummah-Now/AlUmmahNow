/**
 * The admin's Uploads list (Media pipeline, Uploads): api-videos GET /internal/uploads/list, admin-api /api/uploads.
 * docs/media-delivery/SLOW-UPLOADS.md.
 */
import type { AdminJob } from './admin-content';
import type { UploadIssueCode } from './media-delivery';

export const ADMIN_UPLOAD_STATES = ['uploading', 'waiting', 'stopped', 'uploaded'] as const;
export type AdminUploadState = (typeof ADMIN_UPLOAD_STATES)[number];

/** Why an upload will not go on by itself: the creator reads the same reason. */
export type AdminUploadStopReason = 'deleted' | 'account' | 'upload_stopped' | 'needs_reupload' | 'encode_failed' | UploadIssueCode;

export interface AdminUploadRow {
  videoId: string;
  uploadId: string;
  title: string | null;
  titleLocalized: Record<string, string> | null;
  channelId: string | null;
  channelName: string | null;
  channelNameLocalized: Record<string, string> | null;
  state: AdminUploadState;
  /** Only when stopped */
  reason: AdminUploadStopReason | null;
  /** The app's own words for it, in English */
  said: string | null;
  /** Bytes here from the start without a gap, and the file's */
  stored: number;
  fileSize: number;
  /** Bytes a second: over the last pieces, and over all of them */
  speed: number | null;
  averageSpeed: number | null;
  /** Times its app came back to go on (a lost line, a closed app, a pause), or our storage did not take a piece */
  breaks: number;
  lastBreakAt: string | null;
  /** The last break was our storage's, and no piece came since */
  storageFailed: boolean;
  startedAt: string;
  lastByteAt: string | null;
  /** The app and system ("aun-studio/ios"), or a browser's name */
  app: string | null;
  appVersion: string | null;
  /** The last day before it is removed (2027-01-10); null when nothing is going to be removed */
  finishBy: string | null;
  /** Bunny lost the file and gets it again from our storage; null when Bunny is not waiting for one */
  bunnySend: { sent: number; fileSize: number; /** Null until the upload itself is complete */ job: AdminUploadSendJob | null } | null;
}

export type AdminUploadSendJob = Pick<AdminJob, 'id' | 'kind' | 'status' | 'attempts' | 'maxAttempts' | 'nextRunAt' | 'lastError'>;

export interface AdminUploadsPage {
  items: AdminUploadRow[];
  nextCursor: string | null;
}
