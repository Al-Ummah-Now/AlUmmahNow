import type { SystemCreditId } from '@al-ummah/shared-types';
import { playbackList } from '@/lib/video/delivery';


export interface PlayerOptions {
  id: string;
  captionSources?: SystemCreditId[];
  title: string;
  /** Per-language titles (e.g. { en, ar }); the watch page shows the UI language's one */
  titleLocalized?: Record<string, string>;
  channel: string;
  channelName: string;
  /** The channel's name per language (lib/channel-name.ts) */
  channelNameLocalized?: Record<string, string>;
  /** When the video was first published (public and ready); the "Published" label shows it */
  publishedAt?: string;
  /** Moved from YouTube (wiki AUN-YT-IMPORT): the watch page says when it first came out there */
  importedFrom?: { platform?: string; publishedAt?: string | null; postedAt?: string | null; url?: string | null } | null;
  /** A Short cut from a longer video (wiki AUN-SHORTS-EXTRACT SE-10): served only while that video is open to viewers */
  sourceVideo?: import('@al-ummah/shared-types').VideoSourceAttribution;
  isLive?: boolean;
  isPublic?: boolean;
  isUnlisted?: boolean;
  /** Effective creator download permission from the playback API (E14-D1) */
  allowDownloads?: boolean;
  /** Public progressive R2 video.mp4 URL when ready (E14-D5/D6) */
  contentUrl?: string;
  channelAvatar: string;
  /** Channel has the scholar/institution badge (Epic 6.1) */
  channelVerified?: boolean;
  /** Other channels named on the video (AUN-958), in the owner's order; none: left out */
  collaborators?: import('@al-ummah/shared-types').VideoCollaborator[];
  madeForKids?: boolean;
  /** May an ad be beside it (the server decides, docs/features/ads.md)? Missing means no */
  adsAllowed?: boolean;
  channelCover?: string;
  description: string;
  views: string;
  url: string;
  playUrl?: string; // HLS streaming URL from Bunny.net
  /** R2 + Cloudflare CDN beside Bunny (epic #687): which source this play gets (lib/video/delivery.ts) */
  delivery?: import('@/lib/video/delivery').DeliveryView;
  /** Every playable source, signed, in the API's order (the player falls back down the list) */
  sources?: import('@al-ummah/shared-types').PlaybackSourceView[];
  poster?: string; // Video thumbnail/poster image URL
  autoplay: boolean;
  type: string;
  width?: number;
  height?: number;
  duration?: number;
  /** Uploader's choice of Short or video; absent = detected */
  format?: 'short' | 'video';
  /** Short by the shared rule (shared-types video-format.ts) */
  isShort?: boolean;
  availableResolutions?: string[];
  dateCreated: Date;
  likesCount?: number;
  commentsCount?: number;
  userId?: string; // Owner of the video (may delete any comment)
  channelId?: string | null;
  /** Who liked it (used to restore the viewer's like) */
  likes?: VideoReaction[];
  /** Anything but "ready" (or unset, for older videos) shows the processing state instead of the player */
  uploadStatus?: 'initiated' | 'uploading' | 'processing' | 'ready' | 'failed';
  processingIssueKind?: 'encode_failed' | 'needs_reupload' | 'stalled';
  processingIssueCode?: import('@al-ummah/shared-types').UploadIssueCode | string;
  /** The video has chapters (the API's flag): the page holds the chapter bar's place while they load */
  hasChapters?: boolean;
  /** Audio tracks of the package (VideoView.audioTracks; wiki AUN-MULTI-AUDIO) */
  audioTracks?: import('@al-ummah/shared-types').AudioTrackView[];
}

/** True while the video cannot play yet (still uploading or processing at Bunny). */
export function isVideoProcessing(video: Pick<PlayerOptions, 'uploadStatus'>): boolean {
  return video.uploadStatus === 'initiated' || video.uploadStatus === 'uploading' || video.uploadStatus === 'processing';
}

/** True when the video response includes at least one non-empty playable stream URL. */
export function hasPlayableSource(video: Pick<PlayerOptions, 'playUrl' | 'sources' | 'delivery'>): boolean {
  return playbackList(video).length > 0;
}

/**
 * True when the watch/shorts page must show the processing/unavailable state instead of mounting
 * the player (still processing, failed, processingIssueKind set on a non-ready video, or no playable source).
 */
export function isVideoUnavailable(
  video: Pick<PlayerOptions, 'uploadStatus' | 'processingIssueKind' | 'playUrl' | 'sources' | 'delivery'>,
): boolean {
  return (
    isVideoProcessing(video) ||
    video.uploadStatus === 'failed' ||
    (video.uploadStatus !== 'ready' && !!video.processingIssueKind) ||
    !hasPlayableSource(video)
  );
}

export interface VideoReaction {
  userId?: string;
  channelId?: string;
}

/**
 * The player frame starts portrait for a vertical video (its encoded size) and, while the size is
 * unknown, for a Short, so the frame does not flip from 16:9 at loadedmetadata (#1208).
 */
export function startsPortrait(options: Pick<PlayerOptions, 'width' | 'height' | 'isShort'>): boolean {
  if (options.width && options.height) return options.height > options.width;
  return options.isShort === true;
}
