/**
 * Video-related types
 * These types are shared between frontend and backend
 */

import type { LiveEventType, LiveStreamKind } from './live-apps';
import { Timestamps, SoftDelete, Moderation } from './common';
import { SubtitleTrack } from './subtitle';
import { VideoCategory } from './upload-defaults';
import type { VideoFormat } from './video-format';
import type { VideoCollaborator } from './collaborations';
import type { AudioPackageState, AudioTrack, AudioTrackView, DetectedAudioStream } from './audio-tracks';

export interface VideoReciter {
  name: string;
  nameLocalized?: { en?: string; ar?: string };
  riwayah?: string;
}

export interface VideoRecitationMetadata {
  reciter: VideoReciter | null;
  updatedAt: string;
  updatedBy: string;
}

// Re-export VideoCategory for convenience
export { VideoCategory };

export interface VideoChapter {
  id: string;           // UUID for chapter
  startTime: number;    // Start time in seconds
  endTime: number;      // End time in seconds
  title: string;        // Chapter title
  titleLocalized?: {    // Localized titles (optional)
    en?: string;
    ar?: string;
  };
}

export interface VideoChapterData {
  chapters: VideoChapter[];
  source: 'automatic' | 'manual' | 'imported';
  parsedAt: string;     // ISO timestamp
  version: number;      // For future migration
}

export interface VideoObject extends Timestamps, SoftDelete, Moderation {
  id: string;
  title: string;
  titleLocalized?: Record<string, string>; // Multi-language titles
  description: string | null;
  descriptionLocalized?: Record<string, string>; // Multi-language descriptions
  thumbnailUrl: string;
  thumbnailChoices?: string[];
  selectedThumbnailChoice?: number;
  /** Upload processing state; absent on older videos (treated as ready) */
  uploadStatus?: 'initiated' | 'uploading' | 'processing' | 'ready' | 'failed' | 'deleted';
  thumbnailType?: 'auto' | 'custom'; // Type of thumbnail (auto-generated or custom)
  /** How the stored image was chosen. Older records may not carry this information. */
  thumbnailSource?: 'generated' | 'selected';
  /** Receipt for a duplicate import's thumbnail attachment. */
  importThumbnail?: { operationId: string; url: string };
  thumbnailSizes?: {
    hd?: string;    // 1280x720
    sd?: string;    // 640x360
    mobile?: string; // 320x180
    thumb?: string;  // 120x90
  };
  videoUrl: string;
  playUrl?: string; // HLS streaming URL (e.g., https://vz-xxx.b-cdn.net/{videoGuid}/playlist.m3u8)
  userId: string;
  channelId: string | null;
  channel: string;
  channelName: string;
  /** The channel's name per language ('en', 'ar'); pages show their own language's (web lib/channel-name.ts) */
  channelNameLocalized?: Record<string, string>;
  channelAvatarUrl: string;
  channelCoverUrl?: string; // Channel cover/banner image

  // Video metadata
  duration?: number;
  width?: number;
  height?: number;
  availableResolutions?: string[];
  /** Uploader / admin choice of Short or video; absent = detected (see video-format.ts). */
  format?: VideoFormat;
  /** Short by the shared rule; computed by the API (classifyVideoFormat), never stored */
  isShort?: boolean;
  fileSize?: number;

  // Engagement metrics
  views?: number;
  likesCount: number;
  dislikesCount: number;
  commentsCount: number;
  sharesCount?: number;
  /** Per-video comment settings (Story 29.2): on | held (for review) | off */
  commentSettings?: VideoCommentSettings;
  /** Signed-in 18+ only, and who set it (content-flags.ts) */
  ageRestricted?: boolean;
  ageRestrictedBy?: 'creator' | 'staff';
  /** The video's own choice; absent: what its YouTube import recorded (isMadeForKids) */
  madeForKids?: boolean;

  // Status and visibility (video-visibility.ts: public | unlisted | private)
  isPublic?: boolean;
  /** Not public, but open to anyone with the link (never listed, noindex) */
  isUnlisted?: boolean;
  isLive?: boolean;
  isFeatured?: boolean;
  processingStatus?: VideoProcessingStatus;
  /** Saved but not published (docs/specs/CREATOR-STUDIO.md §4.4.1) */
  isDraft?: boolean;

  // SEO and categorization
  tags?: string[];
  category?: VideoCategory;
  /** Who set `category` (see category-suggestion.ts); absent with a category = the uploader */
  categorySource?: 'uploader' | 'ai' | 'admin';
  language?: string;

  // Chapter support
  chapters?: VideoChapterData;
  hasChapters?: boolean;  // Quick check flag

  // Subtitle support
  subtitles?: SubtitleTrack[];
  hasSubtitles?: boolean; // Quick check flag
  subtitleLanguages?: string[]; // Quick lookup: ['en', 'ar', 'ur']

  // Recitation metadata is human supplied; verse text stays in the Quran Foundation path.
  recitation?: VideoRecitationMetadata;

  // Multiple audio tracks (wiki AUN-MULTI-AUDIO). Stored: every track and the package state.
  // Public views (VideoView) replace `audioTracks` with only the tracks viewers can hear (AudioTrackView).
  audioTracks?: AudioTrack[] | AudioTrackView[];
  audioPackage?: AudioPackageState;
  /** Audio streams found in the video's own file (the audio_probe job) */
  audioDetected?: { streams: DetectedAudioStream[]; at: string; jobId?: string };

  // Timestamps
  dateCreated: string;
  dateModified: string;
  publishedAt?: string;
  /** When an imported video first came out elsewhere (server only): its publishedAt once it is public (api-videos lib/published.ts) */
  originalPublishedAt?: string;

  // Scheduling fields
  scheduledPublishDate?: string;        // ISO 8601 datetime in UTC
  scheduledPublishTimezone?: string;    // IANA timezone (e.g., 'America/New_York')
  scheduledPublishStatus?: ScheduledPublishStatus;
  scheduledBy?: string;                 // User ID who scheduled
  scheduledAt?: string;                 // When it was scheduled
  publishedViaSchedule?: boolean;       // True if published via scheduler
  /** Waiting for its premiere (wiki E17 §5.4): closed until it starts; nothing else on the video says so */
  premiereHold?: PremiereHold;

  /** Brought from YouTube by its creator (wiki AUN-YT-IMPORT): the watch page says "Originally published on YouTube" */
  importedFrom?: import('./youtube-import').ImportedFrom | import('./import-sources').SourceImportedFrom;

  /** Provenance stored on a Short extracted from one of the channel's videos (wiki AUN-SHORTS-EXTRACT). */
  extractedFrom?: VideoExtractedFrom;
  /** Public attribution resolved on read when the source video is linked and public or unlisted. */
  sourceVideo?: VideoSourceAttribution;

  // Premiere fields (future enhancement)
  isPremiered?: boolean;
  premiereDate?: string;
  premiereCountdownStarted?: boolean;
  /** The other channels named on the video, in the owner's order (missing when there are none) */
  collaborators?: VideoCollaborator[];
}

/** Provenance stored on a Short extracted from a channel video (AUN-SHORTS-EXTRACT SE10). */
export interface VideoExtractedFrom {
  videoId: string;
  startSec: number;
  endSec: number;
  includeSourceLink?: boolean;
}

/** Clean attribution exposed on public video reads when the source is open to viewers. */
export interface VideoSourceAttribution {
  id: string;
  title: string;
  startSec: number;
  endSec: number;
}

/** Why a video waits: the premiere it will be shown in. */
export interface PremiereHold {
  streamId: string;
  heldAt: string;
  heldBy: string;
  /** It was a draft: cancelling makes it one again, whatever was written meanwhile */
  draft?: boolean;
  /** It was still uploading or processing: its premiere takes its length and thumbnail when it is ready */
  waiting?: boolean;
}

export type ScheduledPublishStatus =
  | 'scheduled'      // Waiting to be published
  | 'publishing'     // Currently being published
  | 'published'      // Successfully published
  | 'failed'         // Failed to publish
  | 'cancelled';     // User cancelled the schedule

export type VideoProcessingStatus =
  | 'pending'
  | 'processing'
  | 'transcoding'
  | 'completed'
  | 'failed'
  | 'archived';

export interface VideoCreateRequest {
  title: string;
  titleLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  channelId?: string;
  thumbnailUrl?: string;
  videoUrl: string;
  isPublic?: boolean;
  tags?: string[];
  category?: VideoCategory;
  language?: string;
  /** Short or video; 'auto' (or absent) detects it (see video-format.ts) */
  format?: VideoFormat | 'auto';
}

export interface VideoUpdateRequest {
  title?: string;
  titleLocalized?: Record<string, string>;
  description?: string;
  descriptionLocalized?: Record<string, string>;
  thumbnailUrl?: string;
  isPublic?: boolean;
  tags?: string[];
  category?: VideoCategory;
  language?: string;
  commentSettings?: VideoCommentSettings;
  ageRestricted?: boolean;
  madeForKids?: boolean;
  /** Short or video; 'auto' clears the choice so it is detected again */
  format?: VideoFormat | 'auto';
}

/** Comments on a video: on, held for the owner's review, or off */
export type VideoCommentSettings = 'on' | 'held' | 'off';

/**
 * Duration filter for video search
 * - 'all': No duration filtering
 * - 'short': Videos <= 180 seconds
 * - 'standard': Videos > 180 seconds and not live
 * - 'live': Live stream videos
 */
export type VideoDurationFilter = 'all' | 'short' | 'standard' | 'live';

/**
 * Schedule filter for video search
 * - 'all': All videos (scheduled and published)
 * - 'scheduled': Only scheduled videos (not yet published)
 * - 'published': Only published videos
 */
export type VideoScheduleFilter = 'all' | 'scheduled' | 'published';

export interface VideoListParams {
  limit?: number;
  cursor?: string;
  channelId?: string;
  channelIds?: string[];
  userId?: string;
  category?: VideoCategory;
  tags?: string[];
  isPublic?: boolean;
  isFeatured?: boolean;
  durationFilter?: VideoDurationFilter;
  scheduleFilter?: VideoScheduleFilter;
  isOwner?: boolean;
  sortBy?: 'dateCreated' | 'views' | 'likesCount' | 'title';
  sortOrder?: 'asc' | 'desc';
}

export interface VideoUploadMetadata {
  title: string;
  description?: string;
  channelId?: string;
  tags?: string[];
  category?: VideoCategory;
  language?: string;
  isPublic?: boolean;
  thumbnail?: {
    type: 'auto' | 'custom';
    data?: string; // Base64 for custom thumbnails
    position?: number; // Frame position (0-100) for auto-generated
    filename?: string;
  };
}

export interface VideoUploadProgress {
  uploadedBytes: number;
  totalBytes: number;
  percentage: number;
  status: 'uploading' | 'processing' | 'completed' | 'failed';
  error?: string;
}

// Scheduling-related types
export interface VideoScheduleRequest {
  videoId: string;
  scheduledPublishDate: string;     // ISO 8601 datetime
  timezone: string;                  // IANA timezone
  notifyOnPublish?: boolean;         // Send notification
  premiereMode?: boolean;            // Enable premiere (future)
}

export interface VideoScheduleUpdateRequest {
  scheduledPublishDate?: string;
  timezone?: string;
  notifyOnPublish?: boolean;
}

export interface ScheduledVideoMetadata {
  videoId: string;
  title: string;
  channelId: string;
  userId: string;
  scheduledPublishDate: string;      // UTC datetime
  timezone: string;
  localScheduledDate: string;        // User's local time
  notifyOnPublish: boolean;
  retryCount: number;
  lastAttempt?: string;
  error?: string;
}

export interface VideoScheduleResponse {
  videoId: string;
  scheduledPublishDate: string;
  localScheduledDate: string;
  timezone: string;
  status: ScheduledPublishStatus;
}

export interface ScheduledVideoListResponse {
  videos: ScheduledVideoInfo[];
  cursor?: string;
  hasMore: boolean;
}

export interface ScheduledVideoInfo {
  videoId: string;
  title: string;
  thumbnailUrl: string;
  thumbnailType?: 'auto' | 'custom'; // Type of thumbnail (auto-generated or custom)
  thumbnailSizes?: {
    hd?: string;    // 1280x720
    sd?: string;    // 640x360
    mobile?: string; // 320x180
    thumb?: string;  // 120x90
  };
  scheduledPublishDate: string;
  localScheduledDate: string;
  timezone: string;
  status: ScheduledPublishStatus;
  timeRemaining?: string;
  canEdit: boolean;
  canCancel: boolean;
}

/**
 * Live Stream Types
 */
export type StreamStatus = 'live' | 'scheduled' | 'ended' | 'offline';

export interface LiveStream {
  id: string;
  title: string;
  thumbnailUrl: string;
  status: StreamStatus;
  viewerCount?: number;
  channel: {
    id: string;
    name: string;
    avatarUrl?: string;
  };
  /** The other channels named on the stream (missing when there are none) */
  collaborators?: VideoCollaborator[];
  category?: string;
  startedAt?: Date;
  scheduledStartTime?: Date;
  endedAt?: Date;
  duration?: number; // seconds
  /** A live stream unless it says premiere (wiki E17) */
  kind?: LiveStreamKind;
  /** Event tag; null while event tags are off */
  eventType?: LiveEventType | null;
  /** For the channel's team only, who alone are given such streams */
  isPrivate?: boolean;
  notStarted?: boolean;
  noRecording?: boolean;
}
