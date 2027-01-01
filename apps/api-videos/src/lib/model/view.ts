import { LIVE_EVENT_TYPES, LIVE_STREAM_KINDS, MEDIA_PROVIDER_IDS, UPLOAD_ISSUE_CODES } from '@al-ummah/shared-types';
import { Bool, DateTime, Str } from "../chanfana-params";
import { z } from "zod";

// Response/view schemas - define what gets returned to clients
// These include computed fields and formatted data for API responses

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

export const LikeView = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    entityId: Str(),
    dateCreated: DateTime(),
});

export const DislikeView = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    entityId: Str(),
    dateCreated: DateTime(),
});

export const SubscriptionView = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    entityId: Str(),
    dateCreated: DateTime(),
});

// Comment view with computed counts instead of full arrays
export const CommentView = z.object({
    id: Str(),
    userId: Str(),
    channelId: Str(),
    videoId: Str(),
    text: Str(),
    dateCreated: DateTime(),
    dateModified: DateTime().optional(),
    likesCount: z.number(),
    dislikesCount: z.number().describe("Always 0: comment dislikes are hidden and not accepted since 2026-11-12 (kept for older clients)"),
    repliesCount: z.number(),
    isEdited: z.boolean(),
    isPinned: z.boolean(),
    ...SoftDeleteFields,
    ...ModerationFields,
    // Note: replies array removed to avoid circular reference
    // Use separate endpoint to get comment replies if needed
});

// A channel credited on a video beside its own (AUN-958), added by lib/credits.ts
export const CollaboratorView = z.object({
    id: Str(),
    name: Str(),
    nameLocalized: z.record(z.string(), z.string()).optional(),
    handle: Str().optional(),
    avatarUrl: Str().optional(),
    isVerified: z.boolean(),
    subscriberCount: z.number().optional().describe("On the video's own answer only"),
    isSubscribed: z.boolean().optional().describe("On the video's own answer, for a signed-in viewer"),
});
export const Collaborators = z.array(CollaboratorView).optional().describe("Channels credited on the video, in the owner's order, without its own channel. Left out when there are none; ignored in a save");

// Video view with computed counts and denormalized channel info
export const VideoView = z.object({
    id: Str(),
    title: Str(),
    description: Str().optional(),
    thumbnailUrl: Str().optional(),
    thumbnailChoices: z.array(z.string()).optional().describe("Frame URLs for the thumbnail picker, signed when necessary. An empty list means that no choices are available yet."),
    selectedThumbnailChoice: z.number().int().optional().describe("Selected R2 frame number (one-based), when it belongs to the current rendition."),
    videoUrl: Str().optional(),
    playUrl: Str().optional().describe("Signed HLS master playlist to play first (sources[0]); clients that try one URL use this"),
    sources: z.array(z.object({
        provider: z.enum(MEDIA_PROVIDER_IDS).describe("Provider label (never a provider-side id)"),
        src: Str().describe("Signed HLS master playlist"),
        type: z.literal('application/x-mpegURL'),
    })).optional().describe("Every playable source in the order to try: play the first, move to the next when one fails (docs/media-delivery/PROVIDERS.md)"),
    blur: z.object({ state: z.enum(['women', 'all']) }).optional().describe("Something in the picture is blurred. `women`: only the women; show the switch, and ask POST /api/videos/{id}/clear-playback when the viewer uses it. `all`: the whole picture, until the video has been checked; no switch. Missing: nothing is blurred, no switch"),
    captionSources: z.array(z.literal('quranFoundation')).optional().describe('Sources of text in published caption tracks'),
    delivery: z.object({ source: z.enum(MEDIA_PROVIDER_IDS) }).optional().describe("The provider that plays first (a label)"),
    userId: Str(),
    channelId: Str(),
    channelName: Str(), // Denormalized for client convenience
    channelNameLocalized: z.record(z.string(), z.string()).optional().describe("The channel's name per language (e.g. { en, ar }); show the page language's name, else channelName"),
    channelAvatarUrl: Str().optional(), // Denormalized for client convenience
    channelCoverUrl: Str().optional(), // Denormalized for client convenience
    channelIsVerified: z.boolean().optional(), // Scholar/institution badge (Epic 6.1)
    collaborators: Collaborators,
    dateCreated: DateTime(),
    dateModified: DateTime(),
    views: z.number(),
    width: z.number().optional(),
    height: z.number().optional(),
    availableResolutions: z.array(z.string()),
    likesCount: z.number(),
    dislikesCount: z.number().describe("Always 0: dislikes are hidden and not accepted since 2026-11-11 (kept for older clients)"),
    commentsCount: z.number(),
    commentSettings: z.enum(["on", "held", "off"]).optional().describe("Comments: on, held for review, off"),
    ageRestricted: z.boolean().optional().describe("Signed-in viewers of 18 or over only"),
    ageRestrictedBy: z.enum(['creator', 'staff']).optional().describe("Who set ageRestricted; what staff set can't be undone by the creator"),
    madeForKids: z.boolean().optional().describe("Made for kids: the video's own choice, or what its YouTube import recorded"),
    isPublic: z.boolean(),
    contentUrl: z.string().optional().describe("Stable public MP4 (480p) for search engines; public R2 videos only (D-SEO-11)"),
    isLive: z.boolean(),
    allowDownloads: z.boolean().optional().describe("Whether viewers may download this video offline (omitted = inherit channel default / true)"),
    titleLocalized: z.record(z.string(), z.string()).optional(),
    descriptionLocalized: z.record(z.string(), z.string()).optional(),
    thumbnailType: z.enum(['auto', 'custom']).optional(),
    thumbnailSizes: z.record(z.string(), z.string()).optional(),
    tags: z.array(z.string()).optional(),
    category: z.string().optional(),
    categorySource: z.enum(['uploader', 'ai', 'admin']).optional().describe("Who set the category; 'ai' = an AI suggestion the owner has not confirmed"),
    language: z.string().optional(),
    duration: z.number().optional(),
    // Upload processing: anything but "ready" shows the "Processing, ready soon" state
    uploadStatus: z.enum(['initiated', 'uploading', 'processing', 'ready', 'failed']).optional(),
    processingIssueKind: z.enum(['encode_failed', 'needs_reupload', 'stalled']).optional().describe("Why processing did not finish"),
    processingIssue: z.object({
        kind: z.enum(['encode_failed', 'needs_reupload', 'stalled']),
        reason: z.string().optional(),
        at: z.string().optional(),
        code: z.enum(UPLOAD_ISSUE_CODES).optional(),
        canContinue: z.boolean().optional().describe("Part of the file is here: the same file goes on from there; absent: the whole file is needed again"),
    }).optional().describe("Processing failure details (returned only to the owner and channel members who may upload)"),
    format: z.enum(['short', 'video']).optional().describe("Uploader's choice of Short or video; absent = detected"),
    isShort: z.boolean().optional().describe("Short (≤ 3 min and vertical or square, or chosen by the uploader); shared rule"),
    sourceVideo: z.object({
        id: Str(),
        title: Str(),
        startSec: z.number(),
        endSec: z.number(),
    }).optional().describe("Source video this Short was extracted from, exposed only when linked and public or unlisted"),
    audioTracks: z.array(z.object({
        id: Str().describe("Track id ('orig' is the original audio)"),
        language: Str().describe("BCP 47 language code"),
        label: Str().describe("The creator's label (e.g. 'Arabic dub')"),
        kind: z.enum(['original', 'dub', 'commentary', 'description']),
        isDefault: z.boolean().describe("The track that plays when the viewer has no saved choice and no track in their site language"),
    })).optional().describe("Audio tracks in the HLS master (EXT-X-MEDIA TYPE=AUDIO, NAME = label, LANGUAGE = language); absent when the video has one track"),
    ...SoftDeleteFields,
    ...ModerationFields,
    // For detailed views, include recent comments
    comments: z.array(CommentView).optional(),
});

// Playlist view with computed counts
export const PlaylistView = z.object({
    id: Str(),
    title: Str(),
    description: Str().optional(),
    /** Per-language names/descriptions ('en', 'ar'); a language without one shows title/description */
    titleLocalized: z.record(z.string(), z.string()).optional(),
    descriptionLocalized: z.record(z.string(), z.string()).optional(),
    thumbnailUrl: Str().optional(),
    userId: Str(),
    channelId: Str({ description: "The channel it belongs to; '' for a personal playlist (made without a channel)" }),
    channelName: Str(), // Denormalized for client convenience
    channelNameLocalized: z.record(z.string(), z.string()).optional().describe("The channel's name per language (e.g. { en, ar }); show the page language's name, else channelName"),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    videosCount: z.number(),
    isPublic: z.boolean(),
    isUnlisted: z.boolean().optional().describe("Link-only: opens for anyone with the link, never listed"),
    visibility: z.enum(["public", "unlisted", "private"]).optional(),
    name: Str().optional(), // Alias of title (shared-types Playlist uses `name`)
    // Derived at read time when there is no custom thumbnailUrl (lib/playlistCovers.ts)
    cover: z.object({ videoId: Str(), thumbnailUrl: Str() }).optional(),
    videos: z.array(Str()).optional(), // Ordered video IDs
    ...SoftDeleteFields,
    ...ModerationFields,
    // Note: video objects are not embedded; use GET /api/playlists/:id?includeVideos=true
    // Use separate endpoint to get playlist videos if needed
});

// Profile view with computed counts
export const ProfileView = z.object({
    id: Str(),
    email: Str().email().optional(),
    userName: Str().optional(),
    firstName: Str().optional(),
    firstNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language first names"),
    lastName: Str().optional(),
    lastNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language last names"),
    displayName: Str().optional().describe("The display name the user typed (may be empty); use resolvedDisplayName to show the user"),
    displayNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language display names"),
    resolvedDisplayName: Str().describe("The name to show for the user (resolveDisplayName in @al-ummah/shared-types: display name in the request language (?lang), plain display name, first + last). Empty when the profile has no name; never the email"),
    bio: Str().optional(),
    bioLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language bios"),
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    timezone: Str().optional().describe("User timezone (IANA format, e.g., 'America/New_York', 'Asia/Dubai')"),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    channelsCount: z.number(),
    handle: Str().optional().describe("The user's @handle (Story 29.5); the public profile is /{locale}/u/@{handle}. Absent: no public profile"),
    publicProfile: z.object({
        showSubscriptions: z.boolean(),
        showPlaylists: z.boolean(),
    }).describe("What the public profile shows, defaults filled in (subscriptions off, public playlists on)"),
    // For detailed views, include channel info
    channels: z.array(z.object({
        id: Str(),
        name: Str(),
        isMain: z.boolean(),
        avatarUrl: Str().optional(),
    })).optional(),
});

// Fields returned for a profile to anyone (see lib/public-views.ts)
export const PublicProfileView = z.object({
    id: Str(),
    userName: Str().optional(),
    displayName: Str().optional().describe("The name to show for the user: the resolved display name (display name, else first + last); never the email"),
    displayNameLocalized: z.record(z.string(), z.string()).optional(),
    resolvedDisplayName: Str().describe("Same as displayName; the field name every profile response shares"),
    bio: Str().optional(),
    bioLocalized: z.record(z.string(), z.string()).optional(),
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    channelsCount: z.number(),
    handle: Str().optional().describe("The user's @handle: their public profile is /{locale}/u/@{handle}"),
});

// The public profile page (Story 29.5): GET /api/users/by-handle/:handle
export const PublicUserProfileView = z.object({
    id: Str(),
    handle: Str(),
    displayName: Str().optional(),
    resolvedDisplayName: Str(),
    displayNameLocalized: z.record(z.string(), z.string()).optional(),
    bio: Str().optional(),
    bioLocalized: z.record(z.string(), z.string()).optional(),
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    dateCreated: DateTime(),
    channels: z.array(z.object({
        id: Str(),
        name: Str(),
        nameLocalized: z.record(z.string(), z.string()).optional(),
        handle: Str().optional(),
        avatarUrl: Str().optional(),
        isVerified: z.boolean().optional(),
    })).describe("The user's public channels"),
    sections: z.object({
        subscriptions: z.boolean(),
        playlists: z.boolean(),
    }).describe("Which lists the owner shows (each has its own endpoint, 404 when hidden)"),
});

// Fields returned for a channel to anyone (see lib/public-views.ts)
export const PublicChannelView = z.object({
    id: Str(),
    /** Set only on the owner's own suspended channel (admin suspension). */
    isSuspended: z.boolean().optional(),
    suspension: z.object({ at: z.string(), reason: z.string().optional() }).optional(),
    /** Channel design (wiki AUN-CHANNEL-DESIGN §12): set on GET /api/channels/:id while the owner's tier includes it; the full design is GET …/design */
    design: z.object({
        version: z.number(),
        themeId: z.string().nullable(),
        modes: z.enum(['both', 'light', 'dark']),
        accent: z.string().nullable(),
        font: z.enum(['theme', 'kufi', 'naskh']),
        derivedFor: z.string(),
        tokens: z.record(z.string(), z.record(z.string(), z.string())),
    }).nullable().optional(),
    userId: Str(),
    name: Str(),
    nameLocalized: z.record(z.string(), z.string()).optional(),
    description: Str().optional(),
    descriptionLocalized: z.record(z.string(), z.string()).optional(),
    isMain: z.boolean(),
    isPrivate: z.boolean().optional(),
    isVerified: z.boolean().optional(),
    verification: z
        .object({ kind: z.enum(['scholar', 'institution']).nullable(), verifiedAt: z.string().nullable() })
        .optional()
        .describe("The verified label while it is granted (wiki Epic 21, E21-D4): kind and date. Granted by admins; the reason is never public"),
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    handle: Str().optional().describe("Unique @handle (display casing)"),
    links: z.array(z.object({ title: Str(), url: Str() })).optional(),
    location: Str().optional(),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    playlistsCount: z.number(),
    videosCount: z.number(),
    subscribersCount: z.number(),
    subscriptionsCount: z.number(),
    likesCount: z.number(),
});

// Channel view with computed counts and stats (owner/admin routes only)
export const ChannelView = z.object({
    id: Str(),
    userId: Str(),
    email: Str().email().optional().describe("Not returned any more; the account's email is on the profile"),
    name: Str(),
    isMain: z.boolean(),
    isPrivate: z.boolean().optional(), // User-controlled privacy
    avatarUrl: Str().optional(),
    coverUrl: Str().optional(),
    handle: Str().optional().describe("Unique @handle (display casing)"),
    links: z.array(z.object({ title: Str(), url: Str() })).optional(),
    contactEmail: Str().optional(),
    location: Str().optional(),
    defaultAllowDownloads: z.boolean().optional().describe("Default allowDownloads value for new videos on this channel (omitted = true)"),
    dateCreated: DateTime(),
    dateModified: DateTime(),
    playlistsCount: z.number(),
    videosCount: z.number(),
    subscribersCount: z.number(),
    subscriptionsCount: z.number(),
    likesCount: z.number(),
    ...SoftDeleteFields,
    ...ModerationFields,
    // Note: recent content arrays removed to avoid circular reference
    // Use separate endpoints to get recent videos/playlists if needed
});

// Legacy exports for backwards compatibility (will be removed when endpoints are updated)
export const Like = LikeView;
export const Dislike = DislikeView;
export const Comment = CommentView;
export const Video = VideoView;
export const Playlist = PlaylistView;
export const Profile = ProfileView;
export const Channel = ChannelView;
export const Subscription = SubscriptionView;

// Phase 2: Live Streaming view models
export const LiveStreamView = z.object({
    id: Str(),
    title: Str(),
    description: Str().optional(),
    userId: Str(),
    channelId: Str(),
    channelName: Str().optional().describe("The channel's name"),
    channelNameLocalized: z.record(z.string(), z.string()).optional().describe("Its names per language"),
    collaborators: Collaborators,
    dateCreated: DateTime(),
    dateModified: DateTime(),
    scheduledStartTime: DateTime().optional(),
    actualStartTime: DateTime().optional(),
    actualEndTime: DateTime().optional(),
    status: z.enum(['scheduled', 'live', 'ended', 'cancelled']),
    isPrivate: z.boolean(),
    allowChat: z.boolean(),
    maxViewers: z.number().optional(),
    currentViewers: z.number(),
    peakViewers: z.number(),
    tags: z.array(z.string()),
    thumbnailUrl: Str().optional(),
    thumbnailSizes: z.record(z.string(), z.string()).optional(),
    thumbnailType: z.enum(['custom', 'video']).optional().describe("custom: uploaded for this stream; video: a premiere showing its video's thumbnail"),
    streamUrl: Str().optional(),
    views: z.number(),
    likesCount: z.number(),
    dislikesCount: z.number().describe("Always 0: dislikes are hidden and not accepted since 2026-11-11 (kept for older clients)"),
    commentsCount: z.number(),
    duration: z.number().optional().describe("Stream duration in seconds"),
    kind: z.enum(LIVE_STREAM_KINDS).optional().describe("A live stream unless it says premiere"),
    eventType: z.enum(LIVE_EVENT_TYPES).nullable().optional().describe("Event tag; null while event tags are off"),
    reminderCount: z.number().int().optional().describe("People who asked to be reminded; 0 while reminders are off"),
    ...SoftDeleteFields,
    ...ModerationFields,
});

// Phase 2: Content Moderation view models
export const ReportView = z.object({
    id: Str(),
    entityType: z.enum(['video', 'comment', 'channel', 'livestream', 'live_chat', 'post']),
    entityId: Str(),
    reporterId: Str(),
    reporterChannelId: Str(),
    reason: z.enum(['child_safety', 'inappropriate', 'spam', 'harassment', 'copyright', 'misinformation', 'other']),
    description: Str().optional(),
    status: z.enum(['pending', 'reviewed', 'resolved', 'dismissed']),
    dateCreated: DateTime(),
    dateResolved: DateTime().optional(),
    moderatorId: Str().optional(),
    moderatorAction: z.enum(['approve', 'remove', 'flag', 'escalate', 'dismiss']).optional(),
});

// Phase 2: Analytics view models
export const AnalyticsDataView = z.object({
    metric: z.string(),
    value: z.number(),
    timestamp: DateTime(),
    metadata: z.record(z.string(), z.any()).optional(),
});

export const AnalyticsSummaryView = z.object({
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
    chartData: z.array(z.object({
        date: DateTime(),
        values: z.record(z.string(), z.number()),
    })).optional(),
});