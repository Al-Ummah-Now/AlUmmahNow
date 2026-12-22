// Queue Message Types - Shared across all services

export enum MessageType {
  // Profile events
  ProfileCreate,
  ProfileUpdate,
  ProfileDelete,
  ProfileView,

  // Channel events
  ChannelCreate,
  ChannelUpdate,
  ChannelDelete,
  ChannelView,

  // Subscription events
  Subscribe,
  Unsubscribe,

  // Video events
  VideoCreate,
  VideoEdit,
  VideoDelete,
  VideoView,
  VideoLike,
  VideoUnlike,
  VideoDislike,
  VideoUndislike,

  // Comment events (video comments)
  CommentCreate,
  CommentEdit,
  CommentDelete,
  CommentLike,
  CommentDislike,
  CommentUnlike,
  CommentUndislike,

  // Playlist events
  PlaylistCreate,
  PlaylistEdit,
  PlaylistDelete,
  PlaylistAdd,
  PlaylistRemove,
  PlaylistClone,

  // Live streaming events
  LiveStreamCreate,
  LiveStreamUpdate,
  LiveStreamStart,
  LiveStreamEnd,
  LiveStreamView,

  // Video upload events
  VideoUploadStarted,
  VideoUploadCompleted,
  VideoUploadCancelled,
  VideoProcessingCompleted,
  VideoUploadFailed,

  // Watch history events
  WatchHistory,

  // Community post comment events
  PostCommentCreated,
  PostCommentUpdated,
  PostCommentLiked,
  PostCommentUnliked,
  PostCommentDeleted,
  PostCommentPinned,
  PostCommentHearted,

  // Community post events
  CommunityPostCreated,
  CommunityPostUpdated,
  CommunityPostLiked,
  CommunityPostUnliked,
  CommunityPostDeleted,
  PollVoted,

  // Channel section events
  ChannelSectionCreate,
  ChannelSectionUpdate,
  ChannelSectionDelete,
  ChannelSectionReorder,
  ChannelSectionView,

  // Channel tab events
  ChannelTabCreate,
  ChannelTabUpdate,
  ChannelTabDelete,
  ChannelTabReorder,
  ChannelTabSwitch,

  // Content moderation events
  ReportCreate,
  ReportResolve,

  // Client-side telemetry forwarded by the web app (A/B exposures, performance beacons).
  // Appended last: values are numeric and already-queued messages must keep their meaning.
  ClientAnalyticsEvent,

  // GDPR erasure completed in api-videos (payload: { userId, timestamp }).
  // Consumers anonymise copies they own (e.g. processor: D1 moderation reports).
  // Appended last for the same reason as above.
  UserDataErased,

  // Notification center (Story 29.10). Explicit values in a reserved range so
  // concurrent additions above cannot shift them.
  // Persist a notification for one recipient (payload: NotificationCreatePayload).
  NotificationCreate = 200,
  // Fan a notification out to a channel's subscribers (payload: NotificationFanoutPayload).
  NotificationFanout = 201,
  // Deliver stored notifications to the recipients' push devices (payload: PushDispatchPayload, Epic 9.4).
  PushDispatch = 202,

  // Search index sync (Story 29.9). Payload: SearchIndexSyncPayload ({ entity, id, object? }).
  // The processor projects the object and updates the D1 search index (no object = deleted).
  // Explicit value in its own reserved range, like the notification types above.
  SearchIndexSync = 210,

  // Analytics (#235). Explicit values in their own reserved range (220-229).
  // Played seconds since the last report for one playback session (payload:
  // VideoWatchTimePayload). The processor adds them to the video and channel
  // rollups' watchTime without counting a view.
  VideoWatchTime = 220,
  // Retention buckets newly reached by one playback session (payload:
  // VideoRetentionPayload). The processor adds them to the video's retention document.
  VideoRetention = 221,

  // AI-assisted moderation (Epic 28). Explicit value in its own reserved range (230-239).
  // Sent by api-videos to the dedicated moderation queue (payload: ModerationScanPayload).
  ModerationScan = 230,
  // AI category suggestion for a video or an upload-form draft (payload: CategorySuggestPayload,
  // see category-suggestion.ts). Same reserved range: it shares the moderation queue's AI consumer.
  CategorySuggest = 231,
  // Pre-publication video review (wiki AUN-VIDEO-REVIEW): api-videos → the moderation queue
  // (payload: VideoReviewScanPayload, video-review.ts). Consumed by the processor.
  VideoReviewScan = 232,
  // The creator appealed a rejection (payload: VideoReviewAppealPayload); the processor opens the appeal row.
  VideoReviewAppeal = 233,
  // Pre-publication review of images (VR16; payload: ImageReviewScanPayload): posts, avatars, banners, profile pictures.
  ImageReviewScan = 234,
  // An enforced AI hide of spam or a charity scam (payload: ModerationAutoHidePayload, ai-moderation.ts):
  // queued by the moderation consumer on the videos queue, applied by the processor (retry, then the DLQ).
  ModerationAutoHide = 235,

  // Admin content job (api-videos lib/admin/jobs.ts), on the admin-jobs queue. Payload: { jobId }.
  AdminJob = 240,

  // Review alerts for the native Admin app (wiki AUN-ADMIN-NATIVE, #1265): held, escalate,
  // opened, claimed, decided (payload: ReviewAlertPayload, review-alerts.ts). Its own queue
  // al-ummah-now-review-alerts (batch size 1, 1 s), consumed by the processor. Range 270-279
  // (260-269 is the captions range; every value must be unique, see message-types.test.ts).
  ReviewAlert = 270,

  // Account erasure, Contact us step (processor contact/erase.ts). Queued by the processor's
  // UserDataErased handler on its own queue so it retries and dead-letters on its own.
  // Payload: ContactDataErasePayload. Explicit value in its own reserved range (250-259).
  ContactDataErase = 250,
  // Account erasure, archive titles step (#1254, processor erasure/archive-titles.ts): replaces the
  // erased creator's titles and channel names in the queue-message archive, one page of archived
  // messages per delivery. Payload: ArchiveTitlesErasePayload (the archive subject key, never the id).
  ArchiveTitlesErase = 251,

  // Captions (AUN-CAPTIONS). Explicit values in their own reserved range (260-269).
  // Quran Foundation Content Sync of the Quran text and the matcher's index (processor quran/sync.ts),
  // on the videos queue (retry with backoff, then the DLQ). Payload: QuranContentSyncPayload.
  QuranContentSync = 260,
  // The creator claimed the video review's transcript as a caption draft (#1296; processor
  // captions/claim.ts): the transcript and the Quran matcher become a draft. Payload: CaptionClaimPayload.
  CaptionClaimTranscript = 261,
  // On-demand transcription (processor captions/job.ts): one step of a caption job (speech-to-text
  // over the job's audio chunks, then the draft), on the videos queue with retry and the DLQ; the
  // last attempt fails the job, refunds its minutes and flags the admin. Payload: CaptionJobPayload.
  CaptionJob = 262,
  // Transcript translation (processor captions/translate.ts): one batch of a translate caption job
  // (the creator's corrected source draft, Quran masked as references, Workers AI DeepSeek then
  // Gemma; DeepL when an admin turned it on), then the translated draft. Same queue, retries and
  // DLQ as CaptionJob. Payload: CaptionTranslatePayload (caption-translation.ts).
  CaptionTranslate = 263,
  // Viewer-side machine translation of a video's title and description (O6; processor
  // captions/metadata.ts): fills metadata_translations, capped by the inline-translation budget.
  // Payload: MetadataTranslatePayload (inline-translation.ts).
  MetadataTranslate = 264,
  // Transcript search (AUN-CAPTIONS §5.10; processor search/transcripts.ts): a published caption
  // track was written or deleted, so its passages in the search index are rebuilt from the stored
  // WebVTT. Videos queue, retry with backoff, then the DLQ and an admin flag.
  // Payload: TranscriptIndexSyncPayload (search/transcripts.ts).
  TranscriptIndexSync = 265,
  // Wake caption jobs sleeping until the caption budget's reset (processor captions/budget-resume.ts):
  // sent by api-videos when an admin's caption settings add budget (and by the Errors page's Retry).
  // A person's jobs first, a page at a time while the budget lasts; its own retries, then the admin is
  // flagged. Payload: CaptionBudgetResumePayload (caption-jobs.ts).
  CaptionBudgetResume = 266,

  // Social auto-post (wiki AUN-SOCIAL, SOC-1; processor social/consumer.ts): something announceable
  // happened on a channel (new video, Short, live, post). Sent by the processor beside the subscriber
  // fan-out; api-videos plans one delivery per matching rule and webhook. Payload: SocialEventPayload.
  SocialEvent = 280,
  // One post to one connected account, or one webhook call: api-videos does the network call, the
  // processor retries with backoff, the last attempt fails it and flags the admin. Payload: SocialDeliveryPayload.
  SocialDelivery = 281,

  // Admin-managed video categories (video-categories.ts). Range 290-299.
  // An admin renamed a category: the processor swaps its old labels for the new ones in the search
  // index text of the videos and channels that have it, one page per delivery (retry with backoff,
  // then the DLQ and the admin Errors page). Payload: CategoryRelabelPayload.
  CategoryRelabel = 290,

  // Shorts (AUN-SHORTS-SUGGEST). Explicit values in their own reserved range (300-309).
  // Suggested Shorts for one video (processor shorts/suggest.ts): reads the transcript and the audio
  // profile, asks the model for clips window by window, keeps the ones that pass the guardrails and
  // writes the ranked suggestions. Videos queue, retry with backoff, the last attempt fails the run.
  // Payload: ShortsSuggestPayload (short-suggestions.ts).
  ShortsSuggest = 300,
}

/**
 * Messages the processor only writes to its debug log (#864). Producers drop them (api-videos and
 * admin-api lib/queue.ts): each one cost three queue operations and a delivery for nothing. The
 * processor still accepts them, for those already queued or replayed from the dead letters. A type
 * that gets a real effect in the processor leaves this list; log-only-messages.test.ts there fails
 * when one of these does more than log.
 */
export const LOG_ONLY_MESSAGE_TYPES: ReadonlySet<MessageType> = new Set([
  MessageType.ProfileCreate, MessageType.ProfileUpdate, MessageType.ProfileDelete, MessageType.ProfileView,
  // Not ChannelUpdate: it makes the channel's share cards
  MessageType.ChannelCreate, MessageType.ChannelDelete, MessageType.ChannelView,
  // Not VideoView: it is counted
  MessageType.VideoCreate, MessageType.VideoEdit, MessageType.VideoDelete,
  MessageType.VideoLike, MessageType.VideoUnlike, MessageType.VideoDislike, MessageType.VideoUndislike,
  MessageType.CommentCreate, MessageType.CommentEdit, MessageType.CommentDelete,
  MessageType.CommentLike, MessageType.CommentUnlike, MessageType.CommentDislike, MessageType.CommentUndislike,
  MessageType.PlaylistCreate, MessageType.PlaylistEdit, MessageType.PlaylistDelete,
  MessageType.PlaylistAdd, MessageType.PlaylistRemove, MessageType.PlaylistClone,
  MessageType.WatchHistory,
  MessageType.PostCommentCreated, MessageType.PostCommentUpdated, MessageType.PostCommentDeleted,
  MessageType.PostCommentLiked, MessageType.PostCommentUnliked, MessageType.PostCommentPinned, MessageType.PostCommentHearted,
  MessageType.ChannelTabCreate, MessageType.ChannelTabUpdate, MessageType.ChannelTabDelete,
  MessageType.ChannelTabReorder, MessageType.ChannelTabSwitch,
]);

/** Payload of MessageType.QuranContentSync. */
export interface QuranContentSyncPayload {
  /** cron (daily), admin (Retry on the Errors page) or bootstrap (QF asked for a full resync) */
  reason: 'cron' | 'admin' | 'bootstrap';
  /** Refetch the snapshot even when QF reports no change */
  rebuild?: boolean;
}

/** Payload of MessageType.CaptionClaimTranscript. */
export interface CaptionClaimPayload {
  videoId: string;
  /** The language the creator says the speech is in (the transcript was auto-detected) */
  language: string;
  /**
   * `review` (default): the review transcript in the private media bucket (`review/…/transcript.json`).
   * `on_device`: a transcript made in desktop Studio, in the subtitles bucket (onDeviceTranscriptKey).
   */
  transcriptKey: string;
  /** Where the transcript came from; absent means `review` */
  source?: 'review' | 'on_device';
  /** The on-device engine, recorded on the draft (e.g. whisper.cpp, large-v3-turbo-q5_0) */
  engine?: { provider: string; model?: string };
  requestedBy: string;
  /** Replace an existing draft of that language */
  replace?: boolean;
  requestedAt: string;
}

/** Payload of MessageType.ArchiveTitlesErase. */
export interface ArchiveTitlesErasePayload {
  /** archiveSubjectKey(userId) of the erased account (SHA-256, no raw id). */
  subject: string;
}

/** Payload of MessageType.ContactDataErase. */
export interface ContactDataErasePayload {
  /** The erased account: its Contact us messages and their staff notes are deleted. */
  userId: string;
}

/** Payload of MessageType.VideoWatchTime. */
export interface VideoWatchTimePayload {
  videoId: string;
  /** Owning channel; null for legacy (imported) videos */
  videoChannelId: string | null;
  /** Played seconds since the previous report, 0 < seconds <= 60 */
  seconds: number;
  sessionId: string;
  viewerId?: string;
  /** Retention buckets the session newly reached in the same flush (else sent as VideoRetention) */
  buckets?: number[];
  /** ISO time of the report (selects the rollup day) */
  timestamp: string;
}

// Generic message structure for queue messages
export interface QueueMessage<T = Record<string, unknown>> {
  id: string;
  type: MessageType;
  payload: T;
  timestamp: number;
  retryCount?: number;
  priority?: 'low' | 'normal' | 'high' | 'critical';
  failureReason?: string;
  failedAt?: string;
  /** Where the request that queued it came from (request-origin.ts; no PII) */
  origin?: import('./request-origin').RequestOrigin;
}

// Result of processing a queue message
export interface ProcessingResult {
  success: boolean;
  error?: string;
  shouldRetry?: boolean;
  processedAt: string;
}
