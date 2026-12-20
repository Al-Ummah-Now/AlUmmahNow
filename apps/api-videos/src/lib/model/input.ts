import { CHANNEL_LINK_TITLE_MAX, DESCRIPTION_TOO_LONG, LINK_TITLE_TOO_LONG, MAX_CHANNEL_LINKS, PLAYLIST_DESCRIPTION_MAX, PLAYLIST_TITLE_MAX, TITLE_TOO_LONG, PLAYLIST_SORT_DIRECTIONS, PLAYLIST_SORT_FIELDS, PLAYLIST_SORT_MODES, CATEGORY_SLUG_PATTERN, LIVE_CHAT_AI_HOLDS, LIVE_EVENT_TYPES, isLiveChatSlowMode } from "@al-ummah/shared-types";
import { Bool, DateTime, Str } from "../chanfana-params";
import { z } from "zod";
import { cappedText, videoTitleMap, videoTitleText } from "../videoTitle";
import { VideoCategory, VIDEO_VISIBILITIES } from "@al-ummah/shared-types";

// Input validation schemas - only fields that users can submit

const imageUrlInput = (description: string) => z.string().nullable().optional()
    .transform((url) => url === null ? '' : url)
    .describe(`${description}. Null or an empty string clears it`);

// Over the cap a playlist's text is refused with its own code, never cut (shared-types text-limits.ts)
const playlistTitleText = (description?: string) => cappedText(PLAYLIST_TITLE_MAX, TITLE_TOO_LONG, description);
const playlistDescriptionText = (description?: string) => cappedText(PLAYLIST_DESCRIPTION_MAX, DESCRIPTION_TOO_LONG, description);

export const CommentInput = z.object({
    text: Str({ description: "Comment text content" }),
});

export const VideoInput = z.object({
    title: videoTitleText("Video title"),
    titleLocalized: videoTitleMap().optional().describe("Multi-language titles (e.g., {'en': 'Title', 'ar': 'العنوان'})"),
    description: Str({ required: false, description: "Video description" }),
    descriptionLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language descriptions"),
    thumbnailUrl: Str({ required: false, description: "Thumbnail URL" }),
    videoUrl: Str({ required: false, description: "Video file URL" }),
    width: z.number().optional(),
    height: z.number().optional(),
    availableResolutions: z.array(z.string()).optional(),
    isPublic: z.boolean().optional(),
    isUnlisted: z.boolean().optional().describe("Unlisted: not public, open to anyone with the link (never listed, noindex)"),
    visibility: z.enum(VIDEO_VISIBILITIES).optional().describe("public | unlisted | private; wins over isPublic / isUnlisted"),
    isLive: z.boolean().optional(),
    allowDownloads: z.boolean().optional().describe("Allow viewers to download this video offline (defaults to channel default / true)"),
    category: z.string().regex(CATEGORY_SLUG_PATTERN).optional().describe("Video category (e.g., 'quran_recitation', 'hadith_studies')"),
    tags: z.array(z.string()).optional().describe("Video tags for search and categorization"),
    language: z.enum(['en', 'ar', 'ur', 'fr']).optional().describe("Primary language of the video content"),
    format: z.enum(['short', 'video', 'auto']).optional().describe("Publish as a Short or as a video; 'auto' (default) detects it"),
});

export const PlaylistInput = z.object({
    title: playlistTitleText("Playlist title (the original name). May be omitted when titleLocalized has a value: then it is the English name, else the Arabic one").optional(),
    description: playlistDescriptionText("Playlist description (defaults to descriptionLocalized's English, else Arabic, value)").optional(),
    titleLocalized: z.record(z.string(), playlistTitleText()).optional().describe("Names per language: only 'en' and 'ar' are kept, trimmed, empty ones dropped (e.g. {'en': 'Lessons', 'ar': 'دروس'})"),
    descriptionLocalized: z.record(z.string(), playlistDescriptionText()).optional().describe("Descriptions per language: only 'en' and 'ar' are kept, trimmed, empty ones dropped"),
    thumbnailUrl: imageUrlInput("Playlist thumbnail URL"),
    videos: z.array(Str()).optional().describe("Videos to add, in order: the channel's own for a channel playlist, any public video for a personal one (validated; above 200 the rest is added by a background job)"),
    isPublic: z.boolean().optional(),
    visibility: z.enum(["public", "unlisted", "private"]).optional().describe("public: listed everywhere; unlisted: anyone with the link, never listed, searched or in sitemaps; private: the owner (and the channel's playlist managers) only. Wins over isPublic"),
    sortMode: z.enum(PLAYLIST_SORT_MODES).optional().describe("manual: the managers' own order; auto: by sortField and sortDirection"),
    sortField: z.enum(PLAYLIST_SORT_FIELDS).optional().describe("Automatic order field: added (to the playlist), published, title, views, duration"),
    sortDirection: z.enum(PLAYLIST_SORT_DIRECTIONS).optional().describe("Automatic order direction"),
});

export const ProfileInput = z.object({
    email: Str({ required: false, description: "Ignored: the profile's email is the signed-in account's" }),
    userName: Str({ required: false, description: "Display username" }),
    displayName: Str({ required: false, description: "Display name" }),
    displayNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language display names"),
    firstName: Str({ required: false, description: "First name" }),
    firstNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language first names"),
    lastName: Str({ required: false, description: "Last name" }),
    lastNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language last names"),
    bio: Str({ required: false, description: "User bio" }),
    bioLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language bios"),
    avatarUrl: imageUrlInput("Profile avatar URL"),
    coverUrl: imageUrlInput("Profile cover image URL"),
    timezone: Str({ required: false, description: "User timezone (IANA format, e.g., 'America/New_York', 'Asia/Dubai')" }),
});

export const ChannelInput = z.object({
    name: Str({ description: "Channel name" }),
    nameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language channel names"),
    description: Str({ required: false, description: "Channel description" }),
    descriptionLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language channel descriptions"),
    isMain: Bool().optional(),
    avatarUrl: imageUrlInput("Channel avatar URL"),
    coverUrl: imageUrlInput("Channel cover image URL"),
    defaultAllowDownloads: z.boolean().optional().describe("Default allowDownloads value for new videos on this channel (defaults to true)"),
});

// Update operations (for PATCH endpoints) - defined explicitly to preserve OpenAPI metadata
export const VideoUpdateInput = z.object({
    expectedPlaceholderTitle: z.string().max(5000).optional().describe("Save a reviewed caption suggestion only while the original placeholder titles still match"),
    title: videoTitleText("Video title").optional(),
    titleLocalized: videoTitleMap().optional().describe("Multi-language titles (e.g., {'en': 'Title', 'ar': 'العنوان'})"),
    description: Str({ required: false, description: "Video description" }),
    descriptionLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language descriptions"),
    thumbnailUrl: Str({ required: false, description: "Thumbnail URL" }),
    videoUrl: Str({ required: false, description: "Video file URL" }),
    width: z.number().optional(),
    height: z.number().optional(),
    availableResolutions: z.array(z.string()).optional(),
    isPublic: z.boolean().optional(),
    isUnlisted: z.boolean().optional().describe("Unlisted: not public, open to anyone with the link (never listed, noindex)"),
    visibility: z.enum(VIDEO_VISIBILITIES).optional().describe("public | unlisted | private; wins over isPublic / isUnlisted"),
    isLive: z.boolean().optional(),
    allowDownloads: z.boolean().optional().describe("Allow viewers to download this video offline (defaults to channel default / true)"),
    category: z.string().regex(CATEGORY_SLUG_PATTERN).nullable().optional().describe("Video category (e.g., 'quran_recitation', 'hadith_studies'); null clears it"),
    tags: z.array(z.string().trim().min(1).max(50)).max(30).optional().describe("Video tags for search and categorization (replaces existing tags)"),
    language: z.enum(['en', 'ar', 'ur', 'fr']).optional().describe("Primary language of the video content"),
    commentSettings: z.enum(['on', 'held', 'off']).optional().describe("Comments: on, held for the owner's review, or off"),
    ageRestricted: z.boolean().optional().describe("Signed-in viewers of 18 or over only. Not available yet: 404 feature_off"),
    madeForKids: z.boolean().optional().describe("Made for kids: no comments, live chat, notifications or personalization (switch ageRules)"),
    format: z.enum(['short', 'video', 'auto']).optional().describe("Publish as a Short or as a video; 'auto' detects it (≤ 3 min and vertical or square = Short)"),
});

export const PlaylistUpdateInput = z.object({
    title: playlistTitleText("Playlist title").optional(),
    description: playlistDescriptionText("Playlist description").optional(),
    titleLocalized: z.record(z.string(), playlistTitleText()).optional().describe("Names per language: only 'en' and 'ar' are kept, trimmed, empty ones dropped; replaces the stored map ({} clears it) (e.g. {'en': 'Lessons', 'ar': 'دروس'})"),
    descriptionLocalized: z.record(z.string(), playlistDescriptionText()).optional().describe("Descriptions per language: only 'en' and 'ar' are kept, trimmed, empty ones dropped; replaces the stored map ({} clears it)"),
    thumbnailUrl: imageUrlInput("Playlist thumbnail URL"),
    isPublic: z.boolean().optional(),
    visibility: z.enum(["public", "unlisted", "private"]).optional().describe("public: listed everywhere; unlisted: anyone with the link, never listed, searched or in sitemaps; private: the owner (and the channel's playlist managers) only. Wins over isPublic"),
    videos: z.array(Str()).optional().describe("Reorder videos: the playlist's current video IDs in the new order (manual order only)"),
    sortMode: z.enum(PLAYLIST_SORT_MODES).optional().describe("manual: the managers' own order; auto: by sortField and sortDirection"),
    sortField: z.enum(PLAYLIST_SORT_FIELDS).optional().describe("Automatic order field: added (to the playlist), published, title, views, duration"),
    sortDirection: z.enum(PLAYLIST_SORT_DIRECTIONS).optional().describe("Automatic order direction"),
    coverVideoId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).nullable().optional().describe("Cover: a video of the playlist whose thumbnail is shown first (falls back to the first visible video); null goes back to automatic"),
});

export const ProfileUpdateInput = z.object({
    email: Str({ required: false, description: "Ignored: the profile's email is the signed-in account's" }),
    userName: Str({ required: false, description: "Display username" }),
    displayName: Str({ required: false, description: "Display name" }),
    displayNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language display names"),
    firstName: Str({ required: false, description: "First name" }),
    firstNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language first names"),
    lastName: Str({ required: false, description: "Last name" }),
    lastNameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language last names"),
    bio: Str({ required: false, description: "User bio" }),
    bioLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language bios"),
    avatarUrl: imageUrlInput("Profile avatar URL"),
    coverUrl: imageUrlInput("Profile cover image URL"),
    timezone: Str({ required: false, description: "User timezone (IANA format, e.g., 'America/New_York', 'Asia/Dubai')" }),
});

/** About-tab link: http(s) URL only (rendered with rel="nofollow noopener noreferrer ugc") */
export const ChannelLinkInput = z.object({
    title: z.string().trim().min(1).max(CHANNEL_LINK_TITLE_MAX, { error: LINK_TITLE_TOO_LONG }),
    url: z.string().trim().max(500).url().refine((u) => /^https?:\/\//i.test(u), { message: "Only http(s) links are allowed" }),
});

export const ChannelUpdateInput = z.object({
    name: Str({ required: false, description: "Channel name" }),
    nameLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language channel names"),
    description: Str({ required: false, description: "Channel description" }),
    descriptionLocalized: z.record(z.string(), z.string()).optional().describe("Multi-language channel descriptions"),
    isMain: z.boolean().optional(),
    avatarUrl: imageUrlInput("Channel avatar URL"),
    coverUrl: imageUrlInput("Channel cover image URL"),
    handle: z.string().trim().max(31).optional().describe("Claim/change the channel @handle (3-30 chars: letters, digits, . _ -)"),
    links: z.array(ChannelLinkInput).max(MAX_CHANNEL_LINKS).optional().describe("About links (replaces the list)"),
    contactEmail: z.union([z.literal(''), z.string().trim().email().max(254)]).optional().describe("Public contact email; empty string clears it"),
    location: z.string().trim().max(100).optional().describe("Location shown on the About tab; empty string clears it"),
    defaultAllowDownloads: z.boolean().optional().describe("Default allowDownloads value for new videos on this channel (defaults to true)"),
});

export const CommentUpdateInput = z.object({
    text: Str({ required: false, description: "Updated comment text" }),
    isPinned: z.boolean().optional(),
});

// Phase 2: Live Streaming input schemas
/** The event tag, one of the fixed list; null takes it off (switch `liveEvents`, wiki E17 §3.1) */
export const LiveEventTypeInput = z.enum(LIVE_EVENT_TYPES).nullable().optional();

/** Live in the apps (wiki E17): the chat's settings, and content made for kids (no chat, replay or reminders) */
const LiveStreamAppFields = {
    chatReplay: z.boolean().optional(),
    slowModeSeconds: z.number().int().refine(isLiveChatSlowMode, '0, 5, 10, 30 or 60').optional(),
    subscribersOnly: z.boolean().optional(),
    aiHold: z.enum(LIVE_CHAT_AI_HOLDS).optional(),
    madeForKids: z.boolean().optional(),
    eventType: LiveEventTypeInput,
};

export const LiveStreamInput = z.object({
    title: videoTitleText("Live stream title"),
    description: Str({ required: false, description: "Live stream description" }),
    scheduledStartTime: z.string().optional().describe("ISO 8601 scheduled start time"),
    isPrivate: z.boolean().optional(),
    allowChat: z.boolean().optional(),
    ...LiveStreamAppFields,
    maxViewers: z.number().optional(),
    tags: z.array(z.string()).optional(),
});

export const LiveStreamUpdateInput = z.object({
    title: videoTitleText("Live stream title").optional(),
    description: Str({ required: false, description: "Live stream description" }),
    scheduledStartTime: z.string().optional().describe("ISO 8601 scheduled start time"),
    isPrivate: z.boolean().optional(),
    allowChat: z.boolean().optional(),
    ...LiveStreamAppFields,
    maxViewers: z.number().optional(),
    tags: z.array(z.string()).optional(),
    status: z.enum(['scheduled', 'live', 'ended', 'cancelled']).optional(),
});

// Phase 2: Content Moderation input schemas
/** Longest report text. The apps stop at 500 characters, plus a timestamp and the reason's note. */
export const REPORT_DESCRIPTION_MAX = 5000;

export const ReportInput = z.object({
    entityType: z.enum(['video', 'comment', 'channel', 'livestream', 'live_chat', 'post']),
    entityId: Str({ description: "ID of the entity being reported" }),
    reason: z.enum(['child_safety', 'inappropriate', 'spam', 'harassment', 'copyright', 'misinformation', 'other']),
    description: z.string().max(REPORT_DESCRIPTION_MAX).optional().describe("Additional details about the report"),
});

export const ModerationActionInput = z.object({
    action: z.enum(['approve', 'remove', 'flag', 'escalate', 'dismiss']),
    reason: Str({ required: false, description: "Reason for the moderation action" }),
    notes: Str({ required: false, description: "Internal moderation notes" }),
});

// Phase 2: Analytics input schemas  
export const AnalyticsQueryInput = z.object({
    entityType: z.enum(['video', 'channel', 'playlist', 'livestream']).optional(),
    entityId: Str({ required: false, description: "Specific entity ID to analyze" }),
    startDate: z.string().optional().describe("ISO 8601 start date for analytics range"),
    endDate: z.string().optional().describe("ISO 8601 end date for analytics range"),
    metrics: z.array(z.enum(['views', 'likes', 'comments', 'shares', 'watch_time', 'engagement_rate'])).optional(),
    granularity: z.enum(['hour', 'day', 'week', 'month']).optional(),
});

// Legacy exports for backwards compatibility (will be removed when endpoints are updated)
export const Comment = CommentInput;
export const Video = VideoInput;
export const Playlist = PlaylistInput;
export const Profile = ProfileInput;
export const Channel = ChannelInput;