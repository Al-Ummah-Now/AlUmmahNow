import { Bool, DateTime, Str } from "./chanfana-params";
import { z } from "zod";
import { PLAYLIST_SORT_DIRECTIONS, PLAYLIST_SORT_FIELDS, PLAYLIST_SORT_MODES, UPLOAD_ISSUE_CODES, type VideoMediaProviders, CATEGORY_SLUG_PATTERN } from "@al-ummah/shared-types";

// Pure business/database models - represent data as stored in R2

// Common fields for soft delete
const SoftDeleteFields = {
    isDeleted: z.boolean().optional(),
    deletedAt: DateTime().optional(),
    markedForDeletion: z.boolean().optional(),
    markedForDeletionAt: DateTime().optional(),
};

// Common fields for moderation
const ModerationFields = {
    isHidden: z.boolean().optional(),
    hiddenAt: DateTime().optional(),
    hiddenByUserId: Str().optional(),
    hiddenReason: Str().optional(),
};

export const Like = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    entityId: Str(),
    dateCreated: DateTime(),
});

export const Dislike = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    entityId: Str(),
    dateCreated: DateTime(),
});

export const Subscription = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    entityId: Str(),
    dateCreated: DateTime(),
});

// Define Comment without replies first
const BaseComment = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    videoId: Str(),
    text: Str(),
    dateCreated: DateTime(),
    dateModified: DateTime().optional(),
    likes: z.array(Like),
    dislikes: z.array(Dislike),
    isEdited: z.boolean().default(false),
    isDeleted: z.boolean().default(false),
    isPinned: z.boolean().default(false),
    isHidden: z.boolean().optional(),
    parentCommentId: Str().optional(),
    status: z.enum(['published', 'held']).optional(),
});

// Define Comment with lazy evaluation for replies to avoid circular reference
export const Comment = BaseComment.extend({
    replies: z.lazy(() => z.array(Comment)).default([]),
});

export const Video = z.object({
    id: Str(),
    title: Str(),
    titleLocalized: z.record(z.string(), z.string()).optional(),
    description: Str().optional(),
    descriptionLocalized: z.record(z.string(), z.string()).optional(),
    thumbnailUrl: Str().optional(),
    thumbnailType: z.enum(['auto', 'custom']).optional(),
    thumbnailSource: z.enum(['generated', 'selected']).optional(),
    importThumbnail: z.object({ operationId: z.string(), url: z.string() }).optional(),
    thumbnailSizes: z.record(z.string(), z.string()).optional(),
    // Bunny's auto thumbnail does not exist yet (lib/processing): views omit thumbnailUrl
    thumbnailPending: z.boolean().optional(),
    videoUrl: Str().optional(),
    playUrl: Str().optional(),
    /** Bunny Stream library the video lives in (lib/bunny/libraries.ts). Private. */
    bunnyLibraryId: z.number().optional(),
    /** Which media providers hold the video and their ids (docs/media-delivery/PROVIDERS.md). Private. */
    media: z.custom<VideoMediaProviders>().optional(),
    userId: Str(),
    /** The channel member who uploaded it, when not the owner (spec CHANNEL-ROLES §8). Private. */
    uploadedBy: Str().optional(),
    channelId: Str(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    views: z.number().default(0),
    width: z.number().optional(),
    height: z.number().optional(),
    duration: z.number().optional(),
    fileSize: z.number().optional(),
    originalFormat: z.string().optional(),
    // Uploader / admin choice of Short or video; absent = detected (shared-types video-format.ts)
    format: z.enum(['short', 'video']).optional(),
    // Provenance when this Short was extracted from one of the channel's videos (wiki AUN-SHORTS-EXTRACT)
    extractedFrom: z.object({
        videoId: Str(),
        startSec: z.number(),
        endSec: z.number(),
        includeSourceLink: z.boolean().optional(),
    }).optional(),
    // Who chose the format by hand, and why detection could not decide (video-format-ops.ts)
    formatSetBy: z.object({ by: z.enum(['owner', 'admin']), userId: z.string(), at: z.string() }).optional(),
    formatIssue: z.object({ reason: z.string(), missing: z.array(z.enum(['duration', 'dimensions'])), at: z.string() }).optional(),
    uploadStatus: z.enum(['initiated', 'uploading', 'processing', 'ready', 'failed']).optional(),
    // Why processing did not finish (lib/processing): Bunny encode failure, an
    // upload whose bytes never arrived (re-upload needed) or a stalled encode.
    processingIssue: z.object({
        kind: z.enum(['encode_failed', 'needs_reupload', 'stalled']),
        reason: z.string().optional(),
        at: z.string(),
        // What the file is (shared-types UPLOAD_ISSUE_CODES); source_changed: lib/media/source-changed.ts
        code: z.enum(UPLOAD_ISSUE_CODES).optional(),
        // Part of the file is here: the same file goes on from there (lib/uploads/lifecycle.ts)
        canContinue: z.boolean().optional(),
    }).optional(),
    // Terminal status whose result (uploader notification, subscriber fan-out)
    // is safely queued; the processing loop re-announces until it matches.
    processingAnnounced: z.enum(['ready', 'failed']).optional(),
    // Per-video processing-check loop (lib/processing/loop.ts); internal.
    processingCheck: z.object({
        loopId: z.string(),
        startedAt: z.string(),
        attempt: z.number(),
        lastCheckedAt: z.string().optional(),
        nextCheckAt: z.string().optional(),
        finishedAt: z.string().optional(),
        outcome: z.string().optional(),
        bunnyStatus: z.number().optional(),
        bunnyProgress: z.number().optional(),
        restarts: z.number().optional(),
    }).optional(),
    // Idempotent initiate (lib/uploads/initiateOnce.ts); internal.
    uploadFingerprint: z.string().optional(),
    lastInitiateAt: z.string().optional(),
    // Upload reaper (lib/uploads/reaper.ts): a placeholder whose bytes never
    // arrived, deleted at Bunny and soft-removed here; internal.
    abandoned: z.object({
        at: z.string(),
        reason: z.string(),
        by: z.string(),
        bunnyDeleted: z.boolean(),
    }).optional(),
    isDeleted: z.boolean().optional(),
    deletedAt: z.string().optional(),
    // Last thumbnail aspect check (lib/thumbnail/repair.ts); internal.
    thumbnailCheck: z.object({
        runId: z.string(),
        at: z.string(),
        dryRun: z.boolean(),
        outcome: z.enum(['ok', 'replaced', 'would_replace', 'flagged', 'skipped', 'error']),
        reason: z.string().optional(),
        thumbnail: z.object({ width: z.number(), height: z.number() }).optional(),
        video: z.object({ width: z.number(), height: z.number() }).optional(),
        previousThumbnailUrl: z.string().optional(),
    }).optional(),
    processingStatus: z.enum(['pending', 'processing', 'transcoding', 'completed', 'failed', 'archived']).optional(),
    // Pre-publication review (shared-types video-review.ts VideoReviewState; wiki AUN-VIDEO-REVIEW).
    // Written only through /internal/review/* and the upload gate (lib/review/gate.ts).
    review: z.object({
        status: z.enum(['checking', 'in_review', 'approved', 'rejected', 'appealed', 'post_review']),
        reviewId: z.string(),
        timing: z.enum(['pre', 'post']),
        since: z.string(),
        etaAt: z.string().optional(),
        holdCause: z.enum(['nsfw', 'risk', 'escalation', 'check_failed', 'budget', 'appeal', 'animated']).optional(),
        reasonCode: z.string().optional(),
        decidedAt: z.string().optional(),
        appealUsed: z.boolean().optional(),
    }).optional(),
    isDraft: z.boolean().optional(),
    tags: z.array(z.string()).default([]),
    category: z.string().regex(CATEGORY_SLUG_PATTERN).optional(),
    // Who set the category: the uploader, the AI (a reviewable suggestion) or an admin
    categorySource: z.enum(['uploader', 'ai', 'admin']).optional(),
    language: z.enum(['en', 'ar', 'ur', 'fr']).optional(),
    // The file's name as picked on upload (bulk rename's {filename})
    originalFilename: z.string().optional(),
    // What the upload said about its file (lib/admin/channelVideos.ts); never in a video view (transformations.ts)
    sourceFile: z.object({ name: z.string(), size: z.number(), edgeHash: z.string().optional() }).optional(),
    uploadedBytes: z.number().optional(),
    availableResolutions: z.array(z.string()).default([]),
    comments: z.array(Comment).default([]),
    likes: z.array(Like).default([]),
    dislikes: z.array(Dislike).default([]),
    isPublic: z.boolean().default(true),
    // Not public but open to anyone with the link: never listed, noindex (@al-ummah/shared-types video-visibility)
    isUnlisted: z.boolean().optional(),
    isLive: z.boolean().default(false),
    // Per-video offline download opt-out (Epic 14, E14-D1; defaults to true when omitted)
    allowDownloads: z.boolean().optional(),
    // Per-video comment settings (Story 29.2): on | held (for review) | off
    commentSettings: z.enum(['on', 'held', 'off']).optional(),
    // Content flags (@al-ummah/shared-types content-flags): signed-in 18+ only; made for kids
    ageRestricted: z.boolean().optional(),
    ageRestrictedBy: z.enum(['creator', 'staff']).optional(),
    madeForKids: z.boolean().optional(),
    // Scheduling fields
    scheduledPublishDate: DateTime().optional(),
    scheduledPublishTimezone: Str().optional(),
    scheduledPublishStatus: z.enum(['scheduled', 'publishing', 'published', 'failed', 'cancelled']).optional(),
    scheduledBy: Str().optional(),
    scheduledAt: DateTime().optional(),
    publishedViaSchedule: z.boolean().optional(),
    // Soft delete and moderation fields
    ...SoftDeleteFields,
    ...ModerationFields,
});

export const Playlist = z.object({
    id: Str(),
    title: Str(),
    description: Str().optional(),
    /** Per-language names/descriptions ('en', 'ar'); a language without one shows title/description */
    titleLocalized: z.record(z.string(), z.string()).optional(),
    descriptionLocalized: z.record(z.string(), z.string()).optional(),
    thumbnailUrl: Str().optional(),
    userId: Str(),
    /** The channel member who created it, when not the channel's owner (`userId`) */
    createdBy: Str().optional(),
    /** '' for a personal playlist (made without a channel, like Watch later): the user's alone */
    channelId: Str(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    videos: z.array(Str()).default([]), // Array of video IDs, stored in the playlist's order
    isPublic: z.boolean().default(true),
    /** Link-only (with isPublic false): opens for anyone with the link, never listed, searched or in sitemaps */
    isUnlisted: z.boolean().optional(),
    // Order (shared-types playlist-bulk.ts): absent on older playlists = manual
    sortMode: z.enum(PLAYLIST_SORT_MODES).optional(),
    sortField: z.enum(PLAYLIST_SORT_FIELDS).optional(),
    sortDirection: z.enum(PLAYLIST_SORT_DIRECTIONS).optional(),
    /** When each video was added (ISO), for the "date added" order */
    videoAddedAt: z.record(z.string(), z.string()).optional(),
    /** When the automatic order was last sorted from fresh video data (ISO) */
    orderRefreshedAt: Str().optional(),
    /** The sort rules the stored automatic order was made with (lib/playlistOrder.ts ORDER_VERSION) */
    orderVersion: z.number().optional(),
    /** Cover: this video's thumbnail when the viewer can see it (lib/playlistCovers.ts) */
    coverVideoId: Str().optional(),
    // Soft delete and moderation fields
    ...SoftDeleteFields,
    ...ModerationFields,
});

// Watch history entry type
const WatchHistoryEntry = z.object({
    videoId: Str(),
    videoTitle: Str().optional(),
    watchTime: z.number().optional(),
    totalDuration: z.number().optional(),
    watchedAt: DateTime(),
    completed: z.boolean().default(false),
});

export const Profile = z.object({
    id: Str(),
    email: Str().email().optional().describe("The account's email; absent when the token that made the profile had none"),
    userName: Str().optional(),
    displayName: Str().optional(),
    displayNameLocalized: z.record(z.string(), z.string()).optional(),
    firstName: Str().optional(),
    firstNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language first names"),
    lastName: Str().optional(),
    lastNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language last names"),
    bio: Str().optional(),
    bioLocalized: z.record(z.string(), z.string()).optional(),
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    timezone: Str().optional().describe("User timezone (IANA format, e.g., 'America/New_York', 'Asia/Dubai')"),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    channels: z.array(Str()).default([]), // Array of channel IDs
    watchHistory: z.array(WatchHistoryEntry).default([]), // Watch history tracking
    subscribedTo: z.array(Str()).default([]), // Channel IDs user is subscribed to (reverse index)
    // Story 29.5: public profile at /{locale}/u/@{handle} (lib/userHandles.ts). No handle, no public page
    handle: Str().optional(),
    publicProfile: z.object({
        showSubscriptions: z.boolean().optional(),
        showPlaylists: z.boolean().optional(),
    }).optional(),
});

export const Channel = z.object({
    id: Str(),
    userId: Str(),
    // Not written any more: the owner's email is the account's (lib/admin/authUsers.ts). Older records may hold one
    email: Str().email().optional(),
    name: Str(),
    nameLocalized: z.record(z.string(), z.string()).optional(),
    description: Str().optional(),
    descriptionLocalized: z.record(z.string(), z.string()).optional(),
    isMain: Bool().default(false),
    isPrivate: z.boolean().optional(), // User-controlled privacy
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    // Story 29.1: unique @handle (display casing; uniqueness is case-insensitive) and About details
    handle: Str().optional(),
    links: z.array(z.object({ title: Str(), url: Str() })).optional(),
    contactEmail: Str().optional(),
    location: Str().optional(),
    // Default offline download setting for new videos on this channel (Epic 14, E14-D1; defaults to true when omitted)
    defaultAllowDownloads: z.boolean().optional(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    playlists: z.array(Str()).default([]), // Array of playlist IDs
    videos: z.array(Str()).default([]), // Array of video IDs
    subscribers: z.array(Subscription).default([]),
    subscriptions: z.array(Subscription).default([]),
    likes: z.array(Like).default([]),
    // Per-channel roles (lib/channelAccess.ts). The owner is userId; never in public views.
    members: z.array(z.object({
        userId: Str(),
        role: z.enum(['admin', 'editor', 'moderator']),
        addedBy: Str(),
        addedAt: Str(),
        updatedAt: Str().optional(),
    })).optional(),
    // When each person last lost or changed a role here (lib/channelTeam.ts stampMemberChanges); never in views
    memberChangedAt: z.record(z.string(), Str()).optional(),
    // Collaborations (lib/collaborations.ts, read and saved through its own route); never in views
    collaborationSettings: z.object({ showInTabs: z.boolean(), whoCanInvite: z.enum(['anyone', 'subscribed', 'nobody']) }).optional(),
    // Soft delete and moderation fields
    ...SoftDeleteFields,
    ...ModerationFields,
});

/** A playlist as answers carry it */
export const PlaylistAnswer = Playlist.omit({ createdBy: true, hiddenByUserId: true });

// Channel Tab Configuration
export const ChannelTab = z.object({
    id: Str({ description: "Tab identifier (home, videos, shorts, etc.)" }),
    name: Str({ description: "Default display name" }),
    nameLocalized: z.record(z.string(), z.string()).optional(),
    icon: Str().optional(),
    type: z.enum(['system', 'custom']),
    visible: Bool({ description: "Whether the tab is visible" }),
    position: z.number().int().min(0),
    url: Str().optional(),
    metadata: z.record(z.string(), z.any()).optional(),
});

export const ChannelTabConfig = z.object({
    channelId: Str(),
    defaultTab: Str({ description: "Default tab ID when visiting channel" }),
    tabs: z.array(ChannelTab),
    version: z.number().int().default(1),
    lastModifiedBy: Str().optional(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    counts: z.object({
        videos: z.number().int(),
        shorts: z.number().int(),
        live: z.number().int(),
        playlists: z.number().int(),
        community: z.number().int(),
        channels: z.number().int(),
    }).optional().describe("Read only: public items per tab (GET). The page hides empty Shorts, Live, Playlists, Community and Channels tabs from visitors; absent when the counts could not be read"),
    hasCollaborations: z.object({ videos: z.boolean(), shorts: z.boolean(), live: z.boolean() }).optional().describe("Read only, with `counts`: which tabs also hold videos and recordings the channel is credited on, not in the counts: such a tab is shown although its count is 0. Left out where the channel's tabs do not show them"),
});

/** The tabs as answers carry them */
export const ChannelTabConfigAnswer = ChannelTabConfig.omit({ lastModifiedBy: true });

export const ChannelTabConfigUpdateInput = z.object({
    defaultTab: Str().optional(),
    tabs: z.array(z.object({
        id: Str(),
        visible: Bool().optional(),
        position: z.number().int().min(0).optional(),
        nameLocalized: z.record(z.string(), z.string()).optional(),
    })).optional(),
});

// Phase 2: Live Streaming models
export const LiveStream = z.object({
    id: Str(),
    title: Str(),
    description: Str().optional(),
    userId: Str(),
    /** The channel member who created it, when not the channel's owner (`userId`) */
    createdBy: Str().optional(),
    channelId: Str(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    scheduledStartTime: DateTime().optional(),
    actualStartTime: DateTime().optional(),
    actualEndTime: DateTime().optional(),
    status: z.enum(['scheduled', 'live', 'ended', 'cancelled']).default('scheduled'),
    isPrivate: z.boolean().default(false),
    allowChat: z.boolean().default(true),
    maxViewers: z.number().optional(),
    currentViewers: z.number().default(0),
    peakViewers: z.number().default(0),
    tags: z.array(z.string()).default([]),
    thumbnailUrl: Str().optional(),
    thumbnailSizes: z.record(z.string(), z.string()).optional(),
    thumbnailType: z.enum(['custom', 'video']).optional().describe("custom: uploaded for this stream; video: a premiere showing its video's thumbnail"),
    streamUrl: Str().optional(),
    rtmpUrl: Str().optional(),
    streamKey: Str().optional(),
    // Live provider (D3, lib/live/*): set when a session is provisioned
    provider: z.enum(['bunny', 'selfhosted']).optional(),
    sessionId: Str().optional().nullable(),
    playbackUrl: Str().optional().nullable(),
    vodUrl: Str().optional().nullable(),
    providerMove: z.enum(['bunny', 'selfhosted']).optional().nullable(),
    isTest: z.boolean().optional(),
    views: z.number().default(0),
    likes: z.array(Like).default([]),
    dislikes: z.array(Dislike).default([]),
    comments: z.array(Comment).default([]),
});

// Phase 2: Content Moderation models
export const Report = z.object({
    id: Str(),
    entityType: z.enum(['video', 'comment', 'channel', 'livestream', 'live_chat', 'post']),
    entityId: Str(),
    reporterId: Str(),
    reporterChannelId: Str(),
    reason: z.enum(['child_safety', 'inappropriate', 'spam', 'harassment', 'copyright', 'misinformation', 'other']),
    description: Str().optional(),
    status: z.enum(['pending', 'reviewed', 'resolved', 'dismissed']).default('pending'),
    dateCreated: DateTime(),
    dateResolved: DateTime().optional(),
    moderatorId: Str().optional(),
    moderatorAction: z.enum(['approve', 'remove', 'flag', 'escalate', 'dismiss']).optional(),
    moderatorNotes: Str().optional(),
});

// Phase 2: Analytics models
export const AnalyticsData = z.object({
    id: Str(),
    entityType: z.enum(['video', 'channel', 'playlist', 'livestream']),
    entityId: Str(),
    metric: z.enum(['views', 'likes', 'comments', 'shares', 'watch_time', 'engagement_rate']),
    value: z.number(),
    timestamp: DateTime(),
    metadata: z.record(z.string(), z.any()).optional(),
});

export const AnalyticsSummary = z.object({
    entityType: z.enum(['video', 'channel', 'playlist', 'livestream']),
    entityId: Str(),
    period: z.object({
        startDate: DateTime(),
        endDate: DateTime(),
    }),
    metrics: z.record(z.string(), z.object({
        current: z.number(),
        previous: z.number().optional(),
        change: z.number().optional(),
        changePercent: z.number().optional(),
    })),
    topPerformingContent: z.array(z.object({
        id: Str(),
        title: Str(),
        metric: z.string(),
        value: z.number(),
    })).optional(),
});

// Utility types for API responses
export const PaginationResponse = z.object({
    cursor: z.string(),
    limit: z.number(),
    data: z.array(z.any()), // Replace `z.any()` with a specific schema if needed
});

export const ResponseError = z.object({
    success: z.boolean().default(false),
    error: z.string(),
    message: z.string().optional(),
});

// Types inferred from zod schemas
export type PaginationResponse<T> = z.infer<typeof PaginationResponse> & { data: T[] };
export type ResponseError = z.infer<typeof ResponseError>;
