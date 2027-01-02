import { syncScholarRef } from './handlers/scholar-refs';
import { applyAutoHide, isAutoHidePayload, type AutoHideEnv } from './moderation/auto-hide';
import { warmChannelShareCards } from './handlers/share-card';
import { notifySubscribersOfPost } from './handlers/post-notify';
import { AlUmmahMessage, ProcessingResult, MessageType, QueueEnvironment } from './types';
import { Logger } from '@al-ummah/logger';
import { handleChannelSectionEvent } from './handlers/channel-section';
import { handlePollVoteEvent } from './handlers/poll-vote';
import { handlePostLikeEvent } from './handlers/post-like';
import { eraseUserPostInteractions } from './lib/post-counters';
import { applyModerationToSearchIndex, handleSearchIndexSync, refreshChannelSearchSubscribers } from './handlers/search-index';
import { handleCategoryRelabel } from './handlers/category-relabel';
import { handleKidsCategorySync } from './kids-check/queue';
import { DELETED_USER_ID } from './lib/deleted-user';
import { retentionIncrements, viewIncrements, watchTimeIncrements } from './lib/analytics-rollup';
import { CounterBatch, type CounterIncrement } from './lib/analytics-counters';
import { RankViewerBatch, rankViewerRow } from './lib/discovery-viewers';
import { notifyLiveStream, notifyVideoProcessing, ProcessingStatus, uploadResultActionUrl, uploadResultDedupeKey } from './lib/websocket-notify';
import {
  eraseUserNotifications,
  fanoutKey,
  fanoutNotificationPage,
  markPushed,
  unpushedNotification,
  insertNotification,
  isNotificationKey,
  pushStoredNotifications,
  reconcileChannelSubscriber,
} from './lib/notifications-store';
import { reminderMaySend } from './lib/live-reminders';
import { blockersOf, nextChannel, stopsHere, withCredited } from './lib/credited-fanout';
import { noteTakenDown } from './lib/collaborators-told';
import { eraseUserModerationData, forgetModerationTexts } from './moderation/store';
import { forgetPostAnswers, forgetReviewAnswers } from './review/answers';
import { eraseUserContactData } from './contact/erase';
import { eraseUserTraces } from './erasure/user-traces';
import { eraseArchiveSubject } from './erasure/archive-subjects';
import { recordEraseTombstone } from './erasure/tombstones';
import { eraseReportedOwner, storeReport } from './erasure/reports';
import { warnArchivePutFailure, archiveTitlesEraseMessage, eraseArchiveTitlesPage, writeArchiveEntry } from './erasure/archive-titles';
import { ARCHIVE_PRIVACY_VERSION, ARCHIVE_TITLES_VERSION, archiveSubjectKey, storageErrorCode } from '@al-ummah/shared-types';
import { ArchiveBatch, archivesInBatch, forBatchArchive } from './lib/archive-batch';
import { archiveEntry } from './lib/archive-record';
import type { NotificationCreatePayload, NotificationFanoutPayload, PushDispatchPayload, PushRetryDevice, ReportSubject, SocialEventPayload } from '@al-ummah/shared-types';
import { featureGate, isKidsCategory, lineParams, loadVideoCategories, noteOpenReport, PUSH_RETRY_DELAYS_SECONDS, type SearchDb } from '@al-ummah/shared-types';
import { socialEventMessage } from './social/consumer';
import { publishAdminLive, isNotificationFanoutKind } from '@al-ummah/shared-types';
import { dispatchPush, enqueuePush } from './push/dispatch';
import { resolvePushProviders, type PushProviders } from './push/provider';
import { shortLinkIncrements, visitIncrements } from './lib/site-visits';
import { isValidEnvelope } from './lib/envelope';

/** Tombstone replacing a user id after GDPR erasure (matches api-videos lib/privacy/user-data.ts). */
export { DELETED_USER_ID };
// Channel tabs are frontend-only, no backend processing needed
// import { handleChannelTabEvent } from './handlers/channel-tab';

export class MessageProcessor {
  private logger: Logger;

  /** Push providers per service; injectable for tests. Otherwise resolved from the env's secrets per batch. */
  private readonly injectedPushProviders: PushProviders | undefined;
  private envPushProviders: PushProviders | undefined;

  /**
   * Analytics increments of the messages processed by this instance. The queue
   * handler creates one processor per batch and flushes once at the end
   * (`batchCounters`), so a batch costs one D1 write transaction; otherwise
   * each message flushes its own.
   */
  // A refused increment is a bug (an unknown entity type silently dropped every site counter, #1476)
  private readonly counters = new CounterBatch((inc, reason) =>
    this.logger.error('Analytics increment refused', { reason, entityType: inc.entityType, entityId: inc.entityId, metric: inc.metric, day: inc.day })
  );
  /** Unique qualified viewers for discovery ranking (lib/discovery-viewers.ts), written with the counters */
  private readonly rankViewers = new RankViewerBatch();
  /** Message ids whose counters/viewers are queued and must not be acked until flushCounters commits. */
  private readonly pendingFlushMessageIds = new Set<string>();
  private readonly batchCounters: boolean;
  /** Archive copies written as one object when the queue batch ends (flushArchive) */
  private readonly archive = new ArchiveBatch();

  constructor(logger: Logger, pushProviders?: PushProviders, opts: { batchCounters?: boolean } = {}) {
    this.logger = logger;
    this.injectedPushProviders = pushProviders;
    this.batchCounters = opts.batchCounters ?? false;
  }

  /** True when this message has analytics counters or viewers waiting for flushCounters(). */
  isPendingCounterFlush(messageId: string): boolean {
    return this.pendingFlushMessageIds.has(messageId);
  }

  private recordMessageCounters(messageId: string, increments: CounterIncrement[], messageTimestamp?: number | string): boolean {
    if (this.counters.hasMessage(messageId)) {
      this.pendingFlushMessageIds.add(messageId);
      return false;
    }
    const added = this.counters.addForMessage(messageId, increments, messageTimestamp);
    if (added) this.pendingFlushMessageIds.add(messageId);
    return added;
  }

  /**
   * Writes the queued analytics increments, per-message dedupe markers and
   * discovery viewers in one atomic D1 batch transaction (#1921). Throws on
   * failure so the queue handler retries the affected messages instead of
   * acknowledging and dropping their counts.
   */
  async flushCounters(env: QueueEnvironment, now = Date.now()): Promise<void> {
    const rows = this.counters.size;
    const viewers = this.rankViewers.size;
    if (rows === 0 && viewers === 0) {
      this.pendingFlushMessageIds.clear();
      return;
    }
    if (!env.NOTIFICATIONS_DB) {
      this.logger.warn('NOTIFICATIONS_DB not bound; analytics increments dropped', { rows, viewers });
      this.counters.clear();
      this.rankViewers.clear();
      this.pendingFlushMessageIds.clear();
      return;
    }
    const extraStatements = this.rankViewers.drainStatements(env.NOTIFICATIONS_DB);
    try {
      await this.counters.flush(env.NOTIFICATIONS_DB, 3, { now, extraStatements });
      this.pendingFlushMessageIds.clear();
      this.logger.debug('Analytics counters written', { rows, viewers });
    } catch (error) {
      this.pendingFlushMessageIds.clear();
      this.logger.error('Failed to write analytics counters', { rows, viewers, error });
      throw error;
    }
  }

  /** Writes the batch's archive copies in one object. Like a single copy, a failed write is only a warning. */
  async flushArchive(env: QueueEnvironment): Promise<void> {
    const messages = this.archive.size;
    if (!messages) return;
    try {
      const key = await this.archive.write(env.MESSAGES_BUCKET);
      this.logger.debug('Queue batch archived', { key, messages });
    } catch (error) {
      this.logger.warn('Queue batch archive write failed', { messages, storageCode: storageErrorCode(error) });
    }
  }

  async processMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<ProcessingResult> {
    const startTime = Date.now();
    if (!this.validateMessage(message)) {
      return { success: false, error: 'Invalid message structure', shouldRetry: false, processedAt: new Date().toISOString() };
    }

    this.logger.debug('Processing message', { messageId: message.id, type: message.type });
    try {
      // Archive the message to R2 first (MESSAGE_ARCHIVE decides which types)
      if (Object.hasOwn(MessageType, message.type) && shouldArchiveMessage(message.type, env.MESSAGE_ARCHIVE)) await this.saveMessageToR2(message, env);

      // Process based on message type
      await this.processByType(message, env);
      if (!this.batchCounters) await this.flushCounters(env);

      const processingTime = Date.now() - startTime;
      this.logger.debug(`Successfully processed message ${message.id} in ${processingTime}ms`);
      
      return {
        success: true,
        processedAt: new Date().toISOString(),
      };
    } catch (error) {
      const processingTime = Date.now() - startTime;
      this.logger.error(`Failed to process message ${message.id} after ${processingTime}ms`, error);
      
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        shouldRetry: this.shouldRetry(error, message.retryCount || 0),
        processedAt: new Date().toISOString(),
      };
    }
  }

  private validateMessage(message: AlUmmahMessage): boolean {
    return isValidEnvelope(message);
  }

  private async processByType(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    switch (message.type) {
      // Profile-related messages
      case MessageType.ProfileCreate:
      case MessageType.ProfileUpdate:
      case MessageType.ProfileDelete:
      case MessageType.ProfileView:
        await this.processProfileMessage(message);
        break;

      // Channel-related messages
      case MessageType.ChannelCreate:
      case MessageType.ChannelUpdate:
      case MessageType.ChannelDelete:
      case MessageType.ChannelView:
        await this.processChannelMessage(message, env);
        break;

      // Subscription messages
      case MessageType.Subscribe:
      case MessageType.Unsubscribe:
        await this.processSubscriptionMessage(message, env);
        break;

      // Notification center (Story 29.10)
      case MessageType.NotificationCreate:
        await this.processNotificationCreate(message, env);
        break;
      case MessageType.NotificationFanout:
        await this.processNotificationFanout(message, env);
        break;
      case MessageType.PushDispatch:
        await this.processPushDispatch(message, env);
        break;

      // Video-related messages
      case MessageType.VideoView:
        await this.processVideoViewMessage(message, env);
        break;

      // Analytics: played seconds (#235)
      case MessageType.VideoWatchTime:
        await this.processVideoWatchTimeMessage(message, env);
        break;

      // Analytics: retention buckets (docs/specs/CREATOR-STUDIO.md §8.4)
      case MessageType.VideoRetention:
        this.processVideoRetentionMessage(message);
        break;

      case MessageType.VideoCreate:
      case MessageType.VideoEdit:
      case MessageType.VideoDelete:
      case MessageType.VideoLike:
      case MessageType.VideoUnlike:
      case MessageType.VideoDislike:
      case MessageType.VideoUndislike:
        await this.processVideoMessage(message, env);
        break;

      // Comment-related messages
      case MessageType.CommentCreate:
      case MessageType.CommentEdit:
      case MessageType.CommentDelete:
      case MessageType.CommentLike:
      case MessageType.CommentDislike:
      case MessageType.CommentUnlike:
      case MessageType.CommentUndislike:
        await this.processCommentMessage(message);
        if (message.type === MessageType.CommentDelete) await forgetModerationTexts(env.REPORTS_DB, 'comment', (message.payload as { commentId: string }).commentId);
        break;

      // Playlist-related messages
      case MessageType.PlaylistCreate:
      case MessageType.PlaylistEdit:
      case MessageType.PlaylistDelete:
      case MessageType.PlaylistAdd:
      case MessageType.PlaylistRemove:
      case MessageType.PlaylistClone:
        await this.processPlaylistMessage(message);
        break;

      // Watch history messages
      case MessageType.WatchHistory:
        await this.processWatchHistoryMessage(message);
        break;

      // Community post comment events
      case MessageType.PostCommentCreated:
      case MessageType.PostCommentUpdated:
      case MessageType.PostCommentLiked:
      case MessageType.PostCommentUnliked:
      case MessageType.PostCommentDeleted:
      case MessageType.PostCommentPinned:
      case MessageType.PostCommentHearted:
        await this.processPostCommentMessage(message);
        if (message.type === MessageType.PostCommentDeleted) await forgetModerationTexts(env.REPORTS_DB, 'post_comment', (message.payload as { commentId: string }).commentId);
        break;

      // Community post events
      case MessageType.CommunityPostCreated:
      case MessageType.CommunityPostUpdated:
      case MessageType.CommunityPostDeleted:
        await this.processCommunityPostMessage(message, env);
        if (message.type === MessageType.CommunityPostDeleted) {
          const { postId, channelId } = message.payload as { postId: string; channelId: string };
          await forgetModerationTexts(env.REPORTS_DB, 'post', postId);
          await forgetPostAnswers(env.REPORTS_DB, channelId, postId);
        }
        break;

      // Post like/unlike events - handled separately for like count calculation
      case MessageType.CommunityPostLiked:
      case MessageType.CommunityPostUnliked:
        await handlePostLikeEvent(message, env, this.logger);
        break;

      // Poll vote event - handled separately for score calculation
      case MessageType.PollVoted:
        await handlePollVoteEvent(message, env, this.logger);
        break;

      // Channel section events
      case MessageType.ChannelSectionCreate:
      case MessageType.ChannelSectionUpdate:
      case MessageType.ChannelSectionDelete:
      case MessageType.ChannelSectionReorder:
      case MessageType.ChannelSectionView:
        await handleChannelSectionEvent(message, env, this.logger);
        break;

      // Upload / processing lifecycle events - pushed to the uploader in realtime
      case MessageType.VideoUploadStarted:
      case MessageType.VideoUploadCompleted:
      case MessageType.VideoProcessingCompleted:
      case MessageType.VideoUploadFailed:
      case MessageType.VideoUploadCancelled:
        await this.processUploadLifecycleMessage(message, env);
        break;

      // Live stream lifecycle events - pushed on the shared live-streams channel
      case MessageType.LiveStreamCreate:
      case MessageType.LiveStreamUpdate:
      case MessageType.LiveStreamStart:
      case MessageType.LiveStreamEnd:
      case MessageType.LiveStreamView:
        await this.processLiveStreamMessage(message, env);
        break;

      // Client-side telemetry (A/B test exposures, web vitals, player performance).
      // Persisted by saveMessageToR2 (kept with MESSAGE_ARCHIVE=client-analytics); nothing else to do.
      case MessageType.ClientAnalyticsEvent:
        // Site visits (D-SEO-9): landing pages and sources as daily site counters
        if ((message.payload as { kind?: string }).kind === 'visit') {
          const payload = message.payload as { events?: unknown[]; receivedAt?: string };
          this.recordMessageCounters(message.id, visitIncrements(Array.isArray(payload.events) ? payload.events : [], String(payload.receivedAt ?? message.timestamp ?? '')), message.timestamp);
        }
        // Short link clicks (alummahnow.link): link type and source as daily site counters
        if ((message.payload as { kind?: string }).kind === 'short_link') {
          const payload = message.payload as { events?: unknown[]; receivedAt?: string };
          this.recordMessageCounters(message.id, shortLinkIncrements(Array.isArray(payload.events) ? payload.events : [], String(payload.receivedAt ?? message.timestamp ?? '')), message.timestamp);
        }
        this.logger.debug('Client analytics batch stored', {
          kind: (message.payload as { kind?: string }).kind,
          eventCount: Array.isArray((message.payload as { events?: unknown[] }).events)
            ? (message.payload as { events: unknown[] }).events.length
            : 0,
        });
        break;

      // Content moderation events
      case MessageType.ReportCreate:
      case MessageType.ReportResolve:
        await this.processReportMessage(message, env);
        break;

      // GDPR erasure (Story 1.3): anonymise the reporter on moderation reports in D1
      case MessageType.UserDataErased:
        await this.processUserDataErased(message, env);
        break;

      // Account erasure, Contact us step (#616): queued by processUserDataErased
      case MessageType.ContactDataErase:
        await this.processContactDataErase(message, env);
        break;
      // Account erasure, archive titles step (#1254): one page of the archive per delivery
      case MessageType.ArchiveTitlesErase:
        await this.processArchiveTitlesErase(message, env);
        break;

      // Enforced AI hide of spam or a charity scam (moderation/auto-hide.ts); a throw retries, then the DLQ
      case MessageType.ModerationAutoHide: {
        if (!isAutoHidePayload(message.payload)) throw new Error('ModerationAutoHide message has an invalid payload');
        await applyAutoHide(env as unknown as AutoHideEnv, message.payload, this.logger);
        break;
      }

      // Search index (Story 29.9): content written outside api-videos
      case MessageType.SearchIndexSync:
        await handleSearchIndexSync(message, env, this.logger);
        break;

      // Admin renamed a video category: its labels in the search index text
      case MessageType.CategoryRelabel:
        await handleCategoryRelabel(message, env, this.logger);
        break;

      // A category's kids switch changed: its videos are re-indexed, which opens or closes their kids checks
      case MessageType.KidsCategorySync:
        await handleKidsCategorySync(message, env, this.logger);
        break;

      // Channel tab events: tabs are frontend-only, there is no backend processing.
      // The message is already archived by saveMessageToR2; acknowledge it. These
      // used to fall through to `Unknown message type`, which was retried and
      // dead-lettered every ChannelTabUpdate (the QA DLQ traffic).
      case MessageType.ChannelTabCreate:
      case MessageType.ChannelTabUpdate:
      case MessageType.ChannelTabDelete:
      case MessageType.ChannelTabReorder:
      case MessageType.ChannelTabSwitch:
        this.logger.debug(`Channel tab event acknowledged: ${MessageType[message.type]}`);
        break;

      default:
        throw new Error(`Unknown message type: ${message.type}`);
    }
  }

  private async processProfileMessage(message: AlUmmahMessage): Promise<void> {
    this.logger.debug(`Processing profile message: ${MessageType[message.type]}`, message.payload);

    const { userId } = message.payload as { userId: string; profileData?: unknown };
    
    // Views can be anonymous (signed-out viewers); every other profile event has an actor.
    if (!userId && message.type !== MessageType.ProfileView) {
      throw new Error('Profile message missing required field: userId');
    }

    // Process profile-related actions
    switch (message.type) {
      case MessageType.ProfileCreate:
        this.logger.debug(`Profile created for user ${userId}`);
        break;
      case MessageType.ProfileUpdate:
        this.logger.debug(`Profile updated for user ${userId}`);
        break;
      case MessageType.ProfileDelete:
        this.logger.debug(`Profile deleted for user ${userId}`);
        break;
      case MessageType.ProfileView:
        this.logger.debug(`Profile viewed by ${userId || 'anonymous'}`);
        break;
    }
  }

  private async processChannelMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    this.logger.debug(`Processing channel message: ${MessageType[message.type]}`, message.payload);

    const { channelId, userId } = message.payload as { channelId: string; userId: string };
    
    // Views can be anonymous (signed-out viewers); every other channel event has an actor.
    if (!channelId || (!userId && message.type !== MessageType.ChannelView)) {
      throw new Error('Channel message missing required fields: channelId, userId');
    }

    // Process channel-related actions
    switch (message.type) {
      case MessageType.ChannelCreate:
        this.logger.debug(`Channel ${channelId} created by user ${userId}`);
        break;
      case MessageType.ChannelUpdate: {
        this.logger.debug(`Channel ${channelId} updated by user ${userId}`);
        // Its share cards are made now (a new avatar, banner or design), not by the first link-preview
        // fetch; a failure throws, so the queue retries, then the DLQ and the admin Errors page
        const action = (message.payload as { action?: string }).action;
        if (action !== 'deleted' && action !== 'suspended') await warmChannelShareCards(env, channelId, this.logger);
        break;
      }
      case MessageType.ChannelDelete:
        this.logger.debug(`Channel ${channelId} deleted by user ${userId}`);
        break;
      case MessageType.ChannelView:
        this.logger.debug(`Channel ${channelId} viewed by ${userId || 'anonymous'}`);
        break;
    }
  }

  private async processSubscriptionMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    this.logger.debug(`Processing subscription message: ${MessageType[message.type]}`, message.payload);

    // api-videos sends targetChannelId (the subscribed-to channel); channelId is the legacy name
    const payload = message.payload as { userId: string; channelId?: string; targetChannelId?: string };
    const userId = payload.userId;
    const channelId = payload.targetChannelId || payload.channelId;

    if (!userId || !channelId) {
      throw new Error('Subscription message missing required fields: userId, channelId');
    }

    // Subscriber index used for notification fan-out (per-channel bell lives
    // on the row). api-videos keeps it in step with the subscription in the
    // same transaction; this re-syncs it from the stored state, so it is
    // correct whatever order the events arrive in.
    if (env.NOTIFICATIONS_DB) {
      await reconcileChannelSubscriber(env.NOTIFICATIONS_DB, channelId, userId, message.type === MessageType.Subscribe ? 'subscribe' : 'unsubscribe');
    }

    // The search index's count (Explore, search, suggestions, channel popularity) follows the live one (#1633)
    await refreshChannelSearchSubscribers(env, channelId, this.logger);

    // Process subscription actions
    switch (message.type) {
      case MessageType.Subscribe:
        this.logger.debug(`User ${userId} subscribed to channel ${channelId}`);
        break;
      case MessageType.Unsubscribe:
        this.logger.debug(`User ${userId} unsubscribed from channel ${channelId}`);
        break;
    }
  }

  private async processVideoMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    this.logger.debug(`Processing video message: ${MessageType[message.type]}`, message.payload);

    // VideoView uses viewerId, other video messages use userId
    const payload = message.payload as { videoId: string; userId?: string; viewerId?: string };
    const { videoId, userId, viewerId } = payload;
    const actualUserId = userId || viewerId; // Use whichever is provided

    if (!videoId) {
      throw new Error('Video message missing required field: videoId');
    }

    // Process video-related actions
    switch (message.type) {
      case MessageType.VideoCreate:
        this.logger.debug(`Video ${videoId} created by user ${actualUserId || 'unknown'}`);
        break;
      case MessageType.VideoEdit:
        this.logger.debug(`Video ${videoId} edited by user ${actualUserId || 'unknown'}`);
        break;
      case MessageType.VideoDelete:
        this.logger.debug(`Video ${videoId} deleted by user ${actualUserId || 'unknown'}`);
        await forgetReviewAnswers(env.REPORTS_DB, videoId);
        await forgetModerationTexts(env.REPORTS_DB, 'video', videoId);
        break;
      case MessageType.VideoView:
        this.logger.debug(`Video ${videoId} viewed by user ${actualUserId || 'anonymous'}`);
        break;
      case MessageType.VideoLike:
        this.logger.debug(`Video ${videoId} liked by user ${actualUserId || 'unknown'}`);
        break;
      case MessageType.VideoUnlike:
        this.logger.debug(`Video ${videoId} unliked by user ${actualUserId || 'unknown'}`);
        break;
      case MessageType.VideoDislike:
        // Dislikes are turned off (owner decision 2026-11-11): the API no longer
        // sends this; one still in the queue is acknowledged and not counted.
        // Stored dislikes stay as they are.
        this.logger.debug(`Video ${videoId} dislike ignored: dislikes are turned off`, { userId: actualUserId });
        break;
      case MessageType.VideoUndislike:
        this.logger.debug(`Video ${videoId} undisliked by user ${actualUserId || 'unknown'}`);
        break;
    }
  }

  private async processVideoViewMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    await this.processVideoMessage(message, env);

    const increments = viewIncrements(message.payload, message.timestamp);
    if (increments && this.recordMessageCounters(message.id, increments, message.timestamp)) {
      this.logger.debug('View rollup queued', { videoId: (message.payload as { videoId?: string }).videoId });
    }
    const viewer = rankViewerRow(message.payload, message.timestamp);
    if (viewer) {
      this.rankViewers.add(viewer);
      this.pendingFlushMessageIds.add(message.id);
    }
  }

  private async processVideoWatchTimeMessage(message: AlUmmahMessage, _env: QueueEnvironment): Promise<void> {
    const payload = message.payload as { videoId?: string };
    const increments = watchTimeIncrements(message.payload, message.timestamp);
    if (!increments) {
      this.logger.warn('Invalid watch-time message ignored', { videoId: payload.videoId });
      return;
    }
    // The retention buckets of the same flush, when the report carries them
    const retention = (message.payload as { buckets?: unknown }).buckets === undefined ? null : retentionIncrements(message.payload, message.timestamp);
    this.recordMessageCounters(message.id, [...increments, ...(retention ?? [])], message.timestamp);
  }

  private processVideoRetentionMessage(message: AlUmmahMessage): void {
    const increments = retentionIncrements(message.payload, message.timestamp);
    if (!increments) {
      this.logger.warn('Invalid retention message ignored', { videoId: (message.payload as { videoId?: string }).videoId });
      return;
    }
    this.recordMessageCounters(message.id, increments, message.timestamp);
  }

  private async processUploadLifecycleMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const payload = message.payload as { videoId?: string; userId?: string; title?: string; error?: string; duration?: number; attempt?: unknown };
    if (!payload.videoId) {
      throw new Error('Upload message missing required field: videoId');
    }

    const statusByType: Partial<Record<MessageType, ProcessingStatus>> = {
      [MessageType.VideoUploadStarted]: 'uploading',
      [MessageType.VideoUploadCompleted]: 'processing',
      [MessageType.VideoProcessingCompleted]: 'ready',
      [MessageType.VideoUploadFailed]: 'failed',
      [MessageType.VideoUploadCancelled]: 'cancelled',
    };
    const status = statusByType[message.type] as ProcessingStatus;
    this.logger.debug(`Video ${payload.videoId} upload status: ${status}`, { userId: payload.userId });

    // Terminal states are stored in the uploader's notification center first so
    // the realtime event carries the stored id (or is skipped when opted out).
    let notificationId: string | null | undefined;
    if (env.NOTIFICATIONS_DB && payload.userId && (status === 'ready' || status === 'failed')) {
      const stored = await insertNotification(env.NOTIFICATIONS_DB, {
        notificationId: crypto.randomUUID(),
        recipientUserId: payload.userId,
        notificationKey: status === 'ready' ? 'uploadReady' : 'uploadFailed',
        params: lineParams({ videoTitle: payload.title || '' }),
        actionUrl: uploadResultActionUrl(payload.videoId, status),
        entityId: payload.videoId,
        dedupeKey: uploadResultDedupeKey(payload.videoId, status, payload.attempt),
      });
      notificationId = stored ? stored.id : null;
    }

    await notifyVideoProcessing(env, payload.videoId, payload.userId, status, {
      title: payload.title,
      error: payload.error,
      duration: payload.duration,
    }, notificationId);
  }

  /**
   * Persist one notification (produced by api-videos, e.g. new comment, reply,
   * new subscriber) and push it unless the producer already did.
   */
  private async processNotificationCreate(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const payload = message.payload as unknown as NotificationCreatePayload;
    if (!payload.recipientUserId || !payload.notificationId || !isNotificationKey(payload.notificationKey)) {
      throw new Error('Notification message missing required fields: recipientUserId, notificationId, notificationKey');
    }
    if (!env.NOTIFICATIONS_DB) {
      this.logger.warn('NOTIFICATIONS_DB not bound; notification not stored', { key: payload.notificationKey });
      return;
    }
    payload.params = lineParams(payload.params);
    const stored = await insertNotification(env.NOTIFICATIONS_DB, payload);
    // Push the row unless it was already pushed: a retry after a failure
    // between store and push still pushes it (SCALABILITY-AUDIT PR-10)
    const pending = await unpushedNotification(env.NOTIFICATIONS_DB, payload);
    this.logger.debug('Notification stored', {
      userId: payload.recipientUserId,
      key: payload.notificationKey,
      stored: !!stored,
      pending: !!pending,
    });
    if (pending) {
      if (!payload.realtimeSent) await pushStoredNotifications(env, [pending], payload);
      await enqueuePush(env, [pending], payload);
      await markPushed(env.NOTIFICATIONS_DB, [pending]);
    }
  }

  /**
   * Queues a SocialEvent (AUN-SOCIAL). Its own message, so planning retries on its own and never repeats the
   * subscriber fan-out; a queue failure here fails this message, which retries (planning is idempotent).
   */
  private async announceToSocial(env: QueueEnvironment, payload: SocialEventPayload): Promise<void> {
    if (!env.MESSAGE_QUEUE) {
      this.logger.warn('MESSAGE_QUEUE not bound; social event not queued', payload as unknown as Record<string, unknown>);
      return;
    }
    await env.MESSAGE_QUEUE.send(socialEventMessage(payload));
  }

  /** Fan a new-video / live-started / new-post notification out to the channel's subscribers. */
  private async processNotificationFanout(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    let payload = message.payload as unknown as NotificationFanoutPayload;
    if (!payload.channelId || !payload.entityId || !isNotificationFanoutKind(payload.kind)) {
      throw new Error('Notification fan-out message missing required fields: kind, channelId, entityId');
    }
    if (!env.NOTIFICATIONS_DB) {
      this.logger.warn('NOTIFICATIONS_DB not bound; fan-out skipped', { kind: payload.kind, channelId: payload.channelId });
      return;
    }
    const reminders = payload.audience === 'reminders';
    if (reminders && !(await reminderMaySend(env, payload))) {
      this.logger.debug('Reminder fan-out skipped', { kind: payload.kind, entityId: payload.entityId });
      return;
    }
    if (await stopsHere(env, payload)) return;
    // Made for kids: nobody is notified, social still hears about it (wiki E20 §5.5). An unreadable switch retries, before anything went out
    if (payload.category) await loadVideoCategories((env as unknown as { SEARCH_DB?: SearchDb }).SEARCH_DB);
    const quiet = (payload.madeForKids === true || isKidsCategory(payload.category)) && (await featureGate(env as never, 'ageRules')).on;
    // The channels a new video names (AUN-958), read before anything went out as well
    if (!quiet) payload = await withCredited(env, payload, message.timestamp);
    payload = { ...payload, params: lineParams(payload.params) };
    const data = {
      notificationKey: fanoutKey(payload.kind),
      params: payload.params,
      actionUrl: payload.actionUrl,
    };
    // The first page also tells social (auto-posts, webhooks): once per event, whatever the subscriber count
    if (!payload.afterUserId && !reminders && !payload.credited?.turn) await this.announceToSocial(env, { channelId: payload.channelId, event: payload.kind === 'live_started' ? 'live' : payload.isHighlight ? 'video' : 'short', entityId: payload.entityId });
    if (quiet) {
      this.logger.debug('Made for kids; subscribers not notified', { entityId: payload.entityId });
      return;
    }
    // One page of subscribers per message (SCALABILITY-AUDIT PR-5): the next
    // page is queued first, so a failure below retries only this page. A video with collaborators
    // goes page after page instead: its next channel must not start while a page is still pushing
    const page = await fanoutNotificationPage(env.NOTIFICATIONS_DB, payload, Date.now(), blockersOf(env, payload));
    let nextQueued = false;
    if (!payload.credited && page.more && page.lastUserId) {
      const next: NotificationFanoutPayload = { ...payload, afterUserId: page.lastUserId };
      if (env.MESSAGE_QUEUE) {
        await env.MESSAGE_QUEUE.send({
          id: `${message.id}:${page.lastUserId}`,
          type: MessageType.NotificationFanout,
          timestamp: Date.now(),
          payload: next as unknown as Record<string, unknown>,
        });
        nextQueued = true;
      }
    }
    // Realtime: one batched call; push: one queue batch; then mark them pushed (PR-6, PR-7, PR-10)
    const pushed = await pushStoredNotifications(env, page.rows, data);
    await enqueuePush(env, page.rows, data);
    await markPushed(env.NOTIFICATIONS_DB, page.rows);
    if (payload.credited) {
      const after = page.more && page.lastUserId ? { ...payload, afterUserId: page.lastUserId } : nextChannel(payload);
      if (after) {
        const next: AlUmmahMessage = { id: `${message.id.split(':')[0]}:${after.credited!.turn}:${after.afterUserId ?? ''}`, type: MessageType.NotificationFanout, timestamp: Date.now(), payload: after as unknown as Record<string, unknown> };
        if (env.MESSAGE_QUEUE) await env.MESSAGE_QUEUE.send(next);
        else await this.processNotificationFanout(next, env);
      }
    }
    // A live start then goes to those who asked to be reminded. After the subscribers, never beside them: both
    // use the dedupe key live:<id>, and two fan-outs in flight could push the same row twice
    if (payload.kind === 'live_started' && !reminders && !page.more) {
      const { afterUserId: _done, ...rest } = payload;
      const next: AlUmmahMessage = { id: `${message.id}:reminders`, type: MessageType.NotificationFanout, timestamp: Date.now(), payload: { ...rest, audience: 'reminders' } as unknown as Record<string, unknown> };
      if (env.MESSAGE_QUEUE) await env.MESSAGE_QUEUE.send(next);
      else await this.processNotificationFanout(next, env);
    }
    this.logger.debug('Notification fan-out page finished', {
      kind: payload.kind,
      channelId: payload.channelId,
      entityId: payload.entityId,
      afterUserId: page.afterUserId,
      recipients: page.rows.length,
      pushed,
      nextQueued,
    });
    if (!payload.credited && page.more && page.lastUserId && !nextQueued) {
      // No queue to page through: carry on in this invocation
      await this.processNotificationFanout({ ...message, payload: { ...payload, afterUserId: page.lastUserId } as unknown as Record<string, unknown> }, env);
    }
  }

  /** Deliver stored notifications to the recipients' push devices (Epic 9.4). */
  private async processPushDispatch(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const payload = message.payload as unknown as PushDispatchPayload;
    if (!Array.isArray(payload.recipients) || !isNotificationKey(payload.notificationKey)) {
      throw new Error('Push dispatch message missing required fields: recipients, notificationKey');
    }
    if (!env.NOTIFICATIONS_DB) {
      this.logger.warn('NOTIFICATIONS_DB not bound; push skipped', { key: payload.notificationKey });
      return;
    }
    const providers = this.injectedPushProviders ?? (this.envPushProviders ??= resolvePushProviders(env));
    const quietHoursEnabled = await featureGate(env, 'quietHours')
      .then((gate) => gate.on)
      .catch((error) => {
        this.logger.warn('quietHours feature gate read failed; treating as off', { error: String(error) });
        return false;
      });
    const { retry, retryErrors, ...summary } = await dispatchPush(env.NOTIFICATIONS_DB, payload, providers, Date.now(), { quietHoursEnabled });
    this.logger.debug('Push dispatch finished', { key: payload.notificationKey, recipients: payload.recipients.length, attempt: payload.attempt ?? 0, retry: retry.length, ...summary });
    if (retry.length > 0) await this.retryPush(message, payload, retry, retryErrors, env);
  }

  /**
   * Devices that failed transiently get the push again later: a delayed PushDispatch for just
   * those installs. When the retries run out it goes to the DLQ, which stores it and flags it on
   * the admin Errors page with Replay (dlq/consumer.ts); a Replay starts the retries over.
   */
  private async retryPush(
    message: AlUmmahMessage,
    payload: PushDispatchPayload,
    devices: PushRetryDevice[],
    errors: Partial<Record<string, string>>,
    env: QueueEnvironment,
  ): Promise<void> {
    const attempt = payload.attempt ?? 0;
    const next: PushDispatchPayload = {
      recipients: [],
      notificationKey: payload.notificationKey,
      ...(payload.params ? { params: payload.params } : {}),
      ...(payload.actionUrl ? { actionUrl: payload.actionUrl } : {}),
      devices,
    };
    const delaySeconds = PUSH_RETRY_DELAYS_SECONDS[attempt];
    if (delaySeconds !== undefined && env.MESSAGE_QUEUE) {
      await env.MESSAGE_QUEUE.send(
        { id: `${message.id}-r${attempt + 1}`, type: MessageType.PushDispatch, timestamp: Date.now(), payload: { ...next, attempt: attempt + 1 } as unknown as Record<string, unknown> },
        { delaySeconds },
      );
      return;
    }
    const reason = `Push not delivered to ${devices.length} device(s) after ${attempt + 1} attempt(s): ${Object.entries(errors).map(([provider, error]) => `${provider} ${error}`).join('; ')}`.slice(0, 500);
    if (!env.DLQ) {
      this.logger.error('[Push] Retries exhausted and no DLQ bound; push dropped', { messageId: message.id, devices: devices.length, reason });
      return;
    }
    this.logger.error('[Push] Retries exhausted; sending to DLQ', { messageId: message.id, devices: devices.length, attempt });
    // attempt 0: a Replay from the Errors page gets the full set of retries again
    await env.DLQ.send({
      id: `${message.id}-dlq`,
      type: MessageType.PushDispatch,
      timestamp: Date.now(),
      payload: { ...next, attempt: 0 } as unknown as Record<string, unknown>,
      retryCount: attempt + 1,
      failureReason: reason,
      failedAt: new Date().toISOString(),
    } as AlUmmahMessage);
  }

  private async processLiveStreamMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const payload = message.payload as { liveStreamId?: string; channelId?: string; status?: string; title?: string };
    if (!payload.liveStreamId) {
      throw new Error('Live stream message missing required field: liveStreamId');
    }
    this.logger.debug(`Live stream ${payload.liveStreamId} event ${MessageType[message.type]}`, { status: payload.status });

    if (message.type === MessageType.LiveStreamView) return;

    await notifyLiveStream(env, payload.liveStreamId, {
      event: message.type === MessageType.LiveStreamCreate ? 'created' : 'updated',
      status: payload.status
        ?? (message.type === MessageType.LiveStreamStart ? 'live' : message.type === MessageType.LiveStreamEnd ? 'ended' : undefined),
      channelId: payload.channelId,
      title: payload.title,
    });
  }

  private async processCommentMessage(message: AlUmmahMessage): Promise<void> {
    this.logger.debug(`Processing comment message: ${MessageType[message.type]}`, message.payload);

    const { commentId, userId, videoId } = message.payload as { commentId: string; userId: string; videoId: string };
    
    if (!commentId || !userId || !videoId) {
      throw new Error('Comment message missing required fields: commentId, userId, videoId');
    }

    // Process comment-related actions
    switch (message.type) {
      case MessageType.CommentCreate:
        this.logger.debug(`Comment ${commentId} created by user ${userId} on video ${videoId}`);
        break;
      case MessageType.CommentEdit:
        this.logger.debug(`Comment ${commentId} edited by user ${userId} on video ${videoId}`);
        break;
      case MessageType.CommentDelete:
        this.logger.debug(`Comment ${commentId} deleted by user ${userId} on video ${videoId}`);
        break;
      case MessageType.CommentLike:
        this.logger.debug(`Comment ${commentId} liked by user ${userId} on video ${videoId}`);
        break;
      case MessageType.CommentDislike:
        // Comment dislikes are turned off (owner decision 2026-11-12): the API no
        // longer sends this; one still in the queue is acknowledged and not
        // counted. Stored dislikes stay as they are.
        this.logger.debug(`Comment ${commentId} dislike ignored: dislikes are turned off`, { videoId, userId });
        break;
      case MessageType.CommentUnlike:
        this.logger.debug(`Comment ${commentId} unliked by user ${userId} on video ${videoId}`);
        break;
      case MessageType.CommentUndislike:
        this.logger.debug(`Comment ${commentId} undisliked by user ${userId} on video ${videoId}`);
        break;
    }
  }

  private async processPlaylistMessage(message: AlUmmahMessage): Promise<void> {
    this.logger.debug(`Processing playlist message: ${MessageType[message.type]}`, message.payload);

    const { playlistId, userId } = message.payload as { playlistId: string; userId: string; videoId?: string };
    
    if (!playlistId || !userId) {
      throw new Error('Playlist message missing required fields: playlistId, userId');
    }

    // Process playlist-related actions
    switch (message.type) {
      case MessageType.PlaylistCreate:
        this.logger.debug(`Playlist ${playlistId} created by user ${userId}`);
        break;
      case MessageType.PlaylistEdit:
        this.logger.debug(`Playlist ${playlistId} edited by user ${userId}`);
        break;
      case MessageType.PlaylistDelete:
        this.logger.debug(`Playlist ${playlistId} deleted by user ${userId}`);
        break;
      case MessageType.PlaylistAdd:
        this.logger.debug(`Video added to playlist ${playlistId} by user ${userId}`);
        break;
      case MessageType.PlaylistRemove:
        this.logger.debug(`Video removed from playlist ${playlistId} by user ${userId}`);
        break;
      case MessageType.PlaylistClone:
        this.logger.debug(`Playlist ${playlistId} cloned by user ${userId}`);
        break;
    }
  }

  private async saveMessageToR2(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    try {
      // Create a structured key: year-month-dayThour-min-sec.id
      const messageDate = new Date(message.timestamp);
      const year = messageDate.getUTCFullYear();
      const month = String(messageDate.getUTCMonth() + 1).padStart(2, '0');
      const day = String(messageDate.getUTCDate()).padStart(2, '0');
      const hour = String(messageDate.getUTCHours()).padStart(2, '0');
      const minute = String(messageDate.getUTCMinutes()).padStart(2, '0');
      const second = String(messageDate.getUTCSeconds()).padStart(2, '0');

      const key = `${year}-${month}-${day}T${hour}-${minute}-${second}.${message.id}`;

      // Human-readable type name and ISO time for queryability; person ids pseudonymised and free
      // text dropped (#1177, lib/archive-record.ts); titles indexed under their owners so an
      // erasure can replace them (#1254, erasure/archive-titles.ts)
      const extra = { typeName: MessageType[message.type], timestampISO: new Date(message.timestamp).toISOString() };
      const entry = await archiveEntry(this.batchCounters ? forBatchArchive(message) : message, env, extra);
      // One R2 write per queue batch instead of one per message (#1922, lib/archive-batch.ts)
      if (this.batchCounters && archivesInBatch(message.type, entry)) {
        this.archive.add(entry.record);
        return;
      }
      await writeArchiveEntry(
        env,
        key,
        message,
        extra,
        // privacy: listed without a read by the one-off rewrite (#1177): already pseudonymised
        { messageType: MessageType[message.type], messageId: message.id, privacy: ARCHIVE_PRIVACY_VERSION, titles: ARCHIVE_TITLES_VERSION },
        undefined,
        entry
      );

      this.logger.debug(`Message ${message.id} saved to R2 bucket with key: ${key}`);
    } catch (error) {
      warnArchivePutFailure(error, message.type, this.logger);
    }
  }

  private async processWatchHistoryMessage(message: AlUmmahMessage): Promise<void> {
    this.logger.debug(`Processing watch history message`, message.payload);

    const { type, userId, videoId, progress, duration } = message.payload as {
      type: string;
      userId: string;
      videoId: string;
      progress: number;
      duration: number;
      timestamp: string;
    };

    if (!type || !userId || !videoId) {
      throw new Error('Watch history message missing required fields: type, userId, videoId');
    }

    // Log watch history events for analytics
    switch (type) {
      case 'watch_started':
        this.logger.debug(`User ${userId} started watching video ${videoId}`);
        break;
      case 'watch_progress':
        if (progress !== undefined && duration !== undefined && duration > 0) {
          const percentage = Math.round((progress / duration) * 100);
          this.logger.debug(`User ${userId} progress on video ${videoId}: ${percentage}% (${progress}s/${duration}s)`);
        } else {
          this.logger.warn(`Watch progress event missing progress/duration fields for video ${videoId}`);
        }
        break;
      case 'watch_completed':
        this.logger.debug(`User ${userId} completed watching video ${videoId}`);
        break;
      default:
        this.logger.warn(`Unknown watch history event type: ${type}`);
    }
  }

  private async processCommunityPostMessage(message: AlUmmahMessage, env?: QueueEnvironment): Promise<void> {
    this.logger.debug(`Processing community post message: ${MessageType[message.type]}`, message.payload);

    const { postId, channelId, actor, skipSocial } = message.payload as {
      postId: string;
      channelId: string;
      skipSocial?: boolean;
      actor?: { userId: string; channelId?: string };
    };

    if (!postId || !channelId) {
      throw new Error('Community post message missing required fields: postId, channelId');
    }

    // Process community post actions
    switch (message.type) {
      case MessageType.CommunityPostCreated:
        this.logger.debug(`Community post ${postId} created on channel ${channelId} by actor`, { actor });
        // A new post (or a scheduled one reaching its time) is announced to social; api-videos checks it is public
        if (env && !skipSocial) await this.announceToSocial(env, { channelId, event: 'post', entityId: postId });
        break;
      case MessageType.CommunityPostUpdated:
        this.logger.debug(`Community post ${postId} updated on channel ${channelId} by actor`, { actor });
        break;
      case MessageType.CommunityPostDeleted:
        this.logger.debug(`Community post ${postId} deleted from channel ${channelId} by actor`, { actor });
        break;
      // CommunityPostLiked/Unliked are now handled by dedicated handlePostLikeEvent handler
      // PollVoted is now handled by dedicated handlePollVoteEvent handler
    }

    // Subscribers hear about a post that went live (handlers/post-notify.ts, Story 29.4): queues the
    // paged fan-out; a failed read or send throws, so the queue retries (then DLQ + admin Errors)
    if (message.type === MessageType.CommunityPostCreated && env) {
      await notifySubscribersOfPost(env as never, channelId, postId, this.logger);
    }

    // The scholar post reference outbox (handlers/scholar-refs.ts): a retryable failure throws, so the
    // queue retries the message; the CMS ignores channels that are not a scholar's primary channel.
    if (env?.community_posts) {
      await syncScholarRef(env, channelId, postId, this.logger);
    }
  }

  private async processPostCommentMessage(message: AlUmmahMessage): Promise<void> {
    this.logger.debug(`Processing post comment message: ${MessageType[message.type]}`, message.payload);

    const { postId, commentId, actor } = message.payload as {
      postId: string;
      commentId: string;
      channelId?: string;
      actor?: { userId: string; channelId?: string };
      parentCommentId?: string;
    };

    if (!postId || !commentId) {
      throw new Error('Post comment message missing required fields: postId, commentId');
    }

    // Process post comment actions
    switch (message.type) {
      case MessageType.PostCommentCreated:
        this.logger.debug(`Comment ${commentId} created on post ${postId} by actor`, { actor });
        break;
      case MessageType.PostCommentUpdated:
        this.logger.debug(`Comment ${commentId} updated on post ${postId} by actor`, { actor });
        break;
      case MessageType.PostCommentLiked:
        this.logger.debug(`Comment ${commentId} liked on post ${postId} by actor`, { actor });
        break;
      case MessageType.PostCommentUnliked:
        this.logger.debug(`Comment ${commentId} unliked on post ${postId} by actor`, { actor });
        break;
      case MessageType.PostCommentDeleted:
        this.logger.debug(`Comment ${commentId} deleted from post ${postId} by actor`, { actor });
        break;
      case MessageType.PostCommentPinned:
        this.logger.debug(`Comment ${commentId} pinned on post ${postId} by actor`, { actor });
        break;
      case MessageType.PostCommentHearted:
        this.logger.debug(`Comment ${commentId} hearted on post ${postId} by actor`, { actor });
        break;
    }
  }

  /**
   * Reports are kept for moderation history after a GDPR erasure, but the
   * reporter's identity is replaced with a tombstone (same value api-videos
   * writes to its R2 copy).
   */
  private async processUserDataErased(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const { userId } = message.payload as { userId?: string };
    if (!userId || userId === DELETED_USER_ID) {
      throw new Error('UserDataErased message missing required field: userId');
    }
    // Contact us messages (#616) are erased by their own queued step, so it retries and
    // dead-letters on its own. Queued first: if a later step fails, this message is
    // retried and queues it again, which is harmless (the step is idempotent).
    await this.queueContactDataErase(message, userId, env);
    // Erase tombstone (#1255) first: whatever names the person later (an error report from an open page, a
    // report in the queue, a copy being refreshed) is refused or anonymised, and what is there now is cleared below
    await recordEraseTombstone(env.REPORTS_DB, userId);
    const result = await env.REPORTS_DB.prepare('UPDATE reports SET reporter_id = ?, reporter_name = NULL WHERE reporter_id = ?')
      .bind(DELETED_USER_ID, userId)
      .run();
    // AI moderation signals (Epic 28): tombstone the author, drop reviewer translations
    await eraseUserModerationData(env.REPORTS_DB, userId, DELETED_USER_ID);
    // Invites, error rows (anonymised, kept for trends) and category suggestions (#1059)
    const traces = await eraseUserTraces(env.REPORTS_DB, env.SEARCH_DB, userId, DELETED_USER_ID);
    this.logger.debug('Erased user traces after user data erasure', { userId, ...traces });
    // Their titles and channel names in the archive become placeholders (#1254): its own queued
    // step, paged, so a large channel never runs in this delivery
    await this.queueArchiveTitlesErase(message, userId, env);
    // Reports about what the person made: who they were, and their words (a comment, a chat message), go
    await eraseReportedOwner(env.REPORTS_DB, userId, DELETED_USER_ID);
    // The archive's pseudonym secret (#1177): the user's archived events no longer lead to them
    const archiveSubject = await eraseArchiveSubject(env.NOTIFICATIONS_DB, userId);
    this.logger.debug('Erased the archive pseudonym secret', { userId, changed: archiveSubject });
    if (env.NOTIFICATIONS_DB) {
      await eraseUserNotifications(env.NOTIFICATIONS_DB, userId);
      // Their community post likes and poll votes come off the counters (PR-2/3/4)
      await eraseUserPostInteractions(env.NOTIFICATIONS_DB, userId);
    }
    this.logger.debug('Anonymised moderation reports after user data erasure', {
      userId,
      changes: (result as { meta?: { changes?: number } })?.meta?.changes ?? 0,
    });
  }

  private async queueContactDataErase(message: AlUmmahMessage, userId: string, env: QueueEnvironment): Promise<void> {
    const step: AlUmmahMessage = {
      id: `${message.id}:contact`,
      type: MessageType.ContactDataErase,
      timestamp: new Date().toISOString(),
      payload: { userId },
    };
    if (env.MESSAGE_QUEUE) {
      await env.MESSAGE_QUEUE.send(step);
      return;
    }
    // No producer binding (local dev): do the step inline
    await this.processContactDataErase(step, env);
  }

  private async queueArchiveTitlesErase(message: AlUmmahMessage, userId: string, env: QueueEnvironment): Promise<void> {
    if (!env.NOTIFICATIONS_DB) return;
    const step = await archiveTitlesEraseMessage(message.id, await archiveSubjectKey(userId));
    if (env.MESSAGE_QUEUE) {
      await env.MESSAGE_QUEUE.send(step);
      return;
    }
    // No producer binding (local dev): every page inline
    await this.processArchiveTitlesErase(step, env);
  }

  /** One page of the erased creator's archived titles; a full page queues the next (idempotent). */
  private async processArchiveTitlesErase(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const { subject } = message.payload as { subject?: string };
    if (!subject) throw new Error('ArchiveTitlesErase message missing required field: subject');
    if (!env.NOTIFICATIONS_DB) return;
    for (;;) {
      const page = await eraseArchiveTitlesPage(env.NOTIFICATIONS_DB, env.MESSAGES_BUCKET as never, subject);
      this.logger.debug('Erased archived titles', { ...page });
      if (!page.more) return;
      if (env.MESSAGE_QUEUE) {
        await env.MESSAGE_QUEUE.send({ ...message, timestamp: new Date().toISOString() });
        return;
      }
    }
  }

  /** Deletes the erased account's Contact us messages and notes (idempotent; contact/erase.ts). */
  private async processContactDataErase(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    const { userId } = message.payload as { userId?: string };
    if (!userId || userId === DELETED_USER_ID) {
      throw new Error('ContactDataErase message missing required field: userId');
    }
    const erased = await eraseUserContactData(env.REPORTS_DB, userId);
    this.logger.debug('Erased Contact us data after user data erasure', { userId, ...erased });
  }

  private async processReportMessage(message: AlUmmahMessage, env: QueueEnvironment): Promise<void> {
    this.logger.debug(`Processing report message: ${MessageType[message.type]}`, message.payload);

    const { reportId, entityType, entityId, reporterId, reason, timestamp } = message.payload as {
      reportId: string;
      entityType: string;
      entityId: string;
      reporterId: string;
      reason: string;
      timestamp: string;
      description?: string;
      moderatorId?: string;
      action?: string;
      moderatorNotes?: string;
    };

    if (!reportId || !entityType || !entityId) {
      throw new Error('Report message missing required fields: reportId, entityType, entityId');
    }

    switch (message.type) {
      case MessageType.ReportCreate:
        const { description, subject } = message.payload as { description?: string; subject?: ReportSubject };
        const createdAt = timestamp || new Date().toISOString();
        await storeReport(env.REPORTS_DB, { id: reportId, entityType, entityId, reporterId, reason, description: description || null, createdAt, subject: subject ?? null }, DELETED_USER_ID);
        // No ads beside a video with an open report. admin-api's 5-minute run does what fails here
        if (entityType === 'video' && env.SEARCH_DB) {
          await noteOpenReport(env.REPORTS_DB as never, env.SEARCH_DB as never, entityId).catch((error) => this.logger.warn('Open report of a video not noted', { videoId: entityId, error: String(error) }));
        }

        this.logger.debug(`Report ${reportId} saved for ${entityType} ${entityId}`, {
          reason,
          reporterId,
        });
        break;

      case MessageType.ReportResolve:
        const { moderatorId, action, moderatorNotes, status } = message.payload as {
          moderatorId?: string;
          action?: string;
          moderatorNotes?: string;
          status?: string;
        };
        const resolvedAt = new Date().toISOString();
        // Dismissals must stay 'dismissed'; older admin-api builds sent no
        // status, so derive it from the action in that case.
        const finalStatus = status === 'dismissed' || status === 'resolved'
          ? status
          : action === 'dismissed' ? 'dismissed' : 'resolved';

        // admin-api has usually written this row already; never erase the
        // notes it stored when the message carries none.
        await env.REPORTS_DB.prepare(`
          UPDATE reports
          SET status = ?,
              moderator_id = COALESCE(?, moderator_id),
              action = COALESCE(?, action),
              moderator_notes = COALESCE(?, moderator_notes),
              resolved_at = COALESCE(resolved_at, ?),
              updated_at = ?
          WHERE id = ?
        `).bind(finalStatus, moderatorId ?? null, action ?? null, moderatorNotes || null, resolvedAt, resolvedAt, reportId).run();

        this.logger.debug(`Report ${reportId} resolved by moderator ${moderatorId}`, {
          action,
          entityType,
          entityId,
        });
        await applyModerationToSearchIndex({ entityType, entityId, action }, env, this.logger);
        await noteTakenDown(env, message.payload as never);
        break;
    }
    // The admin Reports queue changed: live admin pages refetch it (docs/admin/LIVE_OPS.md). Never throws.
    await publishAdminLive(env, 'moderation', { kind: 'changed', key: 'reports', queue: 'reports' });
  }

  private shouldRetry(error: unknown, retryCount: number): boolean {
    // Don't retry if we've already retried too many times
    if (retryCount >= 3) {
      return false;
    }

    // Don't retry validation errors
    if (error instanceof Error && (error.message.includes('missing required fields') || error.message.includes('missing required field'))) {
      return false;
    }

    if (error instanceof Error && error.message.includes('Invalid message structure')) {
      return false;
    }

    // A type this processor does not handle will not start working on a retry.
    if (error instanceof Error && error.message.startsWith('Unknown message type')) {
      return false;
    }

    // Retry for other types of errors (network issues, temporary failures, etc.)
    return true;
  }
}

/**
 * MESSAGE_ARCHIVE: "all" (default, also for unknown values) archives every message,
 * "client-analytics" only ClientAnalyticsEvent (the archive is its only store), "off" none.
 */
export function shouldArchiveMessage(type: MessageType, mode: string | undefined): boolean {
  if (mode === 'off') return false;
  if (mode === 'client-analytics') return type === MessageType.ClientAnalyticsEvent;
  return true;
}
