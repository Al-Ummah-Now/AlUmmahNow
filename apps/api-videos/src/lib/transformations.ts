import { resolvePublicProfilePrivacy } from './userHandles';
// Transformation utilities for converting business models to view models
// This reduces code duplication across endpoints

import { z } from "zod";
import { Video as BusinessVideo, Channel as BusinessChannel, Profile as BusinessProfile, Playlist as BusinessPlaylist, Comment as BusinessComment } from "./types";
import { VideoView, ChannelView, ProfileView, PlaylistView, CommentView } from "./model/view";
import { audibleAudioTracks, can, isUploadIssueCode, type UploadIssueCode, channelRoleOf, creatorReviewView, hasKidsProtections, isShort, resolveDisplayName, type ChannelRoleSource } from "@al-ummah/shared-types";
import { isVideoReady } from './visibility';
import { withoutMoveMark } from './channelMoveData';
import { getCommentSettings, isCommentVisible, StoredComment, publicComment } from './comments';
import { PUBLIC_DISLIKES_COUNT } from './reactions';
import { countSubscribers } from './subscriptions';

/**
 * The stored video without server-only processing fields, as every video view
 * returns it: no check-loop state (processingCheck), no raw Bunny failure text
 * (processingIssue → processingIssueKind), and no auto thumbnail URL until the
 * video is ready and Bunny's image exists (it would 404: clients show their
 * placeholder). Used by the detail view and every list view.
 * Dislikes are hidden (owner decision 2026-11-11): a stored `dislikes` list
 * goes out empty (the field stays for older clients), and `dislikesCount`
 * is PUBLIC_DISLIKES_COUNT (0). Comments never travel with a row, only their
 * number (publicCommentsCount); the detail view adds the published ones.
 */
/** Stored fields no video view returns (server-only state). */
type PrivateVideoField =
    | 'processingCheck' | 'processingIssue' | 'thumbnailPending' | 'thumbnailSource' | 'importThumbnail' | 'reviewShadow'
    | 'womenBlur' | 'blurFile' | 'r2' | 'media' | 'mediaOverride' | 'bunnyLibraryId' | 'tusUpload' | 'bunnyCopy' | 'uploadFingerprint' | 'lastInitiateAt' | 'abandoned' | 'processingAnnounced' | 'thumbnailCheck' | 'audioPackage' | 'audioDetected' | 'sourceSha256' | 'sourceFile' | 'uploadedBytes' | 'originalFilename' | 'uploadRound' | 'extractedFrom'
    | 'uploadRefundedAt' | 'tooLongRefusedAt' | 'adminImport' | 'originalPublishedAt' | 'uploadUncharged' | 'comments';

export function publicVideoFields<T extends Record<string, any>>(video: T): Omit<T, PrivateVideoField> & { processingIssueKind?: 'encode_failed' | 'needs_reupload' | 'stalled' } {
    // Review internals (hold cause, ids, the shadow marker) never leave the server; the creator-safe
    // part goes out (docs/specs/VIDEO-REVIEW.md §3): status, ETA, reason, appeal
    // Provider internals stay server-side too (docs/media-delivery/PROVIDERS.md §Our APIs only): which
    // providers hold the video, their ids and libraries, an admin's playback pin (who set it, why),
    // transcode state and upload bookkeeping. Clients
    // play the signed `sources` / playUrl the API adds, never a provider id.
    const {
        processingCheck: _check, processingIssue, thumbnailPending, review: storedReview, reviewShadow: _shadow,
        womenBlur: _womenBlur, blurFile: _blurFile, r2: _r2, media: _media, mediaOverride: _override, bunnyLibraryId: _library, tusUpload: _tus, bunnyCopy: _bunnyCopy, uploadFingerprint: _fingerprint, sourceSha256: _sha, sourceFile: _file, uploadedBytes: _bytes, originalFilename: _name, uploadRound: _round, lastInitiateAt: _initiate,
        abandoned: _abandoned, processingAnnounced: _announced, thumbnailCheck: _thumbCheck, thumbnailSource: _thumbSource, importThumbnail: _importThumbnail,
        // Extra audio tracks (wiki AUN-MULTI-AUDIO): viewers get only the tracks the package plays
        // (id, language, label, kind, default); uploads, jobs and review stay in the Studio view
        audioTracks: _audioTracks, audioPackage: _audioPackage, audioDetected: _audioDetected,
        // Raw provenance stays server-side so private/deleted source IDs never leak; VideoFetch resolves public `sourceVideo`
        extractedFrom: _extractedFrom,
        // Upload bookkeeping (#1429 plan limits): the refund mark, the too-long refusal, an admin's or free import
        uploadRefundedAt: _refunded, tooLongRefusedAt: _refused, adminImport: _adminImport, originalPublishedAt: _original, uploadUncharged: _uncharged,
        // The comment routes decide who sees which comment
        comments: _comments,
        ...rest
    } = video as Record<string, any>;
    const review = creatorReviewView(storedReview);
    const audioTracks = audibleAudioTracks(video as never);
    const hideThumbnail = (thumbnailPending || !isVideoReady(video)) && video.thumbnailType !== 'custom';
    return {
        ...rest,
        ...(Array.isArray(rest.dislikes) ? { dislikes: [] } : {}),
        ...(processingIssue ? { processingIssueKind: processingIssue.kind } : {}),
        ...(review ? { review } : {}),
        ...(audioTracks.length ? { audioTracks } : {}),
        ...(hideThumbnail ? { thumbnailUrl: undefined, thumbnailSizes: undefined } : {}),
    } as never;
}

/** The name of the file a video was uploaded from, for Studio alone. Spread after publicVideoFields() where only the channel's people read. */
export const studioFileName = (video: { originalFilename?: string }): { originalFilename?: string } => (video.originalFilename ? { originalFilename: video.originalFilename } : {});

/**
 * What only the people who may upload to the video's channel get: the name of its file, and the processing issue
 * with its reason (why an upload failed or stalled; they re-upload it). Visitors only ever get processingIssueKind
 * from publicVideoFields(); the check-loop state stays server-side for everyone.
 * Spread after publicVideoFields() in list views.
 */
export function uploaderFields(
    video: { userId?: string | null; channelId?: string | null; originalFilename?: string; processingIssue?: { kind?: string; reason?: string; at?: string; code?: string; canContinue?: boolean } | null },
    channel: ChannelRoleSource | null | undefined,
    viewerId: string | null | undefined,
): { originalFilename?: string; processingIssue?: { kind: 'encode_failed' | 'needs_reupload' | 'stalled'; reason?: string; at?: string; code?: UploadIssueCode; canContinue?: boolean } } {
    if (!viewerId) return {};
    // The channel of now; the record's own owner only where it names none
    const mayUpload = channel ? can(channelRoleOf(channel, viewerId), 'video.upload') : !video.channelId && !!video.userId && video.userId === viewerId;
    if (!mayUpload) return {};
    const issue = video.processingIssue;
    if (!issue?.kind) return studioFileName(video);
    return {
        ...studioFileName(video),
        processingIssue: {
            kind: issue.kind as 'encode_failed' | 'needs_reupload' | 'stalled',
            ...(issue.reason ? { reason: issue.reason } : {}),
            ...(issue.at ? { at: issue.at } : {}),
            ...(isUploadIssueCode(issue.code) ? { code: issue.code } : {}),
            ...(issue.canContinue ? { canContinue: true } : {}),
        },
    };
}

// Transform a business video to a view model
export function transformVideoToView(
    video: z.infer<typeof BusinessVideo>,
    channel?: z.infer<typeof BusinessChannel> | null
): z.infer<typeof VideoView> {
    // Held-for-review, hidden and deleted comments are never exposed with the video
    // and comment dislikes are hidden (2026-11-12): they go out empty
    const publicComments = (video.comments || [])
        .filter((comment) => isCommentVisible(comment as unknown as StoredComment))
        .map((comment) => publicComment(comment as unknown as StoredComment) as unknown as typeof comment);
    return {
        ...publicVideoFields(video),
        // Stored comments as they are (minus hidden ones and dislikes), as before zod 4 typed them precisely
        comments: (hasKidsProtections(video) ? [] : publicComments) as unknown as z.infer<typeof VideoView>['comments'],
        commentSettings: getCommentSettings(video),
        ...(hasKidsProtections(video) ? { madeForKids: true } : {}),
        ...channelNameFields(channel),
        channelAvatarUrl: channel?.avatarUrl,
        channelCoverUrl: channel?.coverUrl,
        // Set only by admins (admin-api channel verification); not in the business schema
        channelIsVerified: (channel as { isVerified?: boolean } | null | undefined)?.isVerified === true,
        likesCount: video.likes?.length || 0,
        dislikesCount: PUBLIC_DISLIKES_COUNT,
        commentsCount: publicComments.length,
        isShort: isShort(video),
    };
}

// Transform a business channel to a view model
export function transformChannelToView(channel: z.infer<typeof BusinessChannel>, subscribers?: number): z.infer<typeof ChannelView> {
    // Admin bookkeeping stays out of every view (who suspended it, the holds),
    // and so does the channel team: it is read through GET /:id/members, which
    // checks members.view
    // Bunny collection ids are internal too (lib/channelCollection.ts)
    // Images waiting for pre-publication review (VR16): never their URL, only that one is being checked
    // The owner's email belongs to their account, not to the channel (older records hold a copy)
    const { email: _email, suspension, suspensionHolds: _holds, hiddenBeforeSuspension: _before, members: _members, memberChangedAt: _changed, collaborationSettings: _collaborations, bunnyCollectionId: _collection, bunnyCollections: _collections, pendingImages, ...rest } = withoutMoveMark(channel) as typeof channel & {
        pendingImages?: Record<string, { status?: string }>;
        suspension?: { at?: string; reason?: string; by?: string };
        suspensionHolds?: unknown;
        hiddenBeforeSuspension?: unknown;
        members?: unknown;
        memberChangedAt?: unknown;
        collaborationSettings?: unknown;
        bunnyCollectionId?: unknown;
        bunnyCollections?: unknown;
    };
    const subs = subscribers ?? countSubscribers(channel.subscriptions);
    return {
        ...(rest as typeof channel),
        ...(rest.name ? { name: shownName(rest.name) } : {}),
        ...(rest.nameLocalized ? { nameLocalized: shownNames(rest.nameLocalized) } : {}),
        ...(suspension ? { suspension: { at: suspension.at, ...(suspension.reason ? { reason: suspension.reason } : {}) } } : {}),
        ...(pendingImages && Object.keys(pendingImages).length ? { pendingImages: pendingImageStatus(pendingImages) } : {}),
        playlistsCount: channel.playlists?.length || 0,
        videosCount: channel.videos?.length || 0,
        subscribersCount: subs,
        subscriptionsCount: subs,
        likesCount: channel.likes?.length || 0,
    };
}

// Transform a business profile to a view model
export function transformProfileToView(profile: z.infer<typeof BusinessProfile>, locale?: string): z.infer<typeof ProfileView> {
    return {
        id: profile.id,
        email: profile.email,
        userName: profile.userName && shownName(profile.userName),
        firstName: profile.firstName && shownName(profile.firstName),
        firstNameLocalized: shownNames(profile.firstNameLocalized),
        lastName: profile.lastName && shownName(profile.lastName),
        lastNameLocalized: shownNames(profile.lastNameLocalized),
        displayName: profile.displayName && shownName(profile.displayName),
        displayNameLocalized: shownNames(profile.displayNameLocalized),
        // What others see (the edit form keeps the raw displayName above)
        resolvedDisplayName: resolveDisplayName(profile, locale),
        bio: profile.bio,
        bioLocalized: profile.bioLocalized,
        avatarUrl: profile.avatarUrl,
        coverUrl: profile.coverUrl,
        // The owner's own view: a new picture or banner is being checked (VR16); never its URL
        ...((profile as { pendingImages?: Record<string, { status?: string }> }).pendingImages ? { pendingImages: pendingImageStatus((profile as { pendingImages?: Record<string, { status?: string }> }).pendingImages!) } : {}),
        timezone: profile.timezone,
        dateCreated: profile.dateCreated,
        dateModified: profile.dateModified,
        channelsCount: profile.channels?.length || 0,
        ...(profile.handle ? { handle: profile.handle } : {}),
        publicProfile: resolvePublicProfilePrivacy(profile.publicProfile),
        // For detailed views, channels array can be populated separately
        channels: undefined,
    };
}

// Transform a business playlist to a view model
export function transformPlaylistToView(
    playlist: z.infer<typeof BusinessPlaylist>,
    channel?: z.infer<typeof BusinessChannel> | null,
    visibleVideos?: string[],
): z.infer<typeof PlaylistView> {
    const videos = visibleVideos ?? playlist.videos ?? [];
    return {
        id: playlist.id,
        title: playlist.title,
        description: playlist.description,
        ...(playlist.titleLocalized ? { titleLocalized: playlist.titleLocalized } : {}),
        ...(playlist.descriptionLocalized ? { descriptionLocalized: playlist.descriptionLocalized } : {}),
        thumbnailUrl: playlist.thumbnailUrl,
        userId: playlist.userId,
        channelId: playlist.channelId,
        ...channelNameFields(channel),
        dateCreated: playlist.dateCreated,
        dateModified: playlist.dateModified,
        videosCount: videos.length,
        isPublic: playlist.isPublic,
        ...(playlist.isUnlisted ? { isUnlisted: true } : {}),
        visibility: playlist.isPublic !== false ? 'public' : playlist.isUnlisted === true ? 'unlisted' : 'private',
        name: playlist.title,
        videos,
    };
}

// Transform a business comment to a view model
export function transformCommentToView(comment: z.infer<typeof BusinessComment>): z.infer<typeof CommentView> {
    return {
        ...comment,
        ...(Array.isArray(comment.dislikes) ? { dislikes: [] } : {}),
        likesCount: comment.likes?.length || 0,
        dislikesCount: PUBLIC_DISLIKES_COUNT,
        repliesCount: comment.replies?.length || 0,
        // Transform nested replies if present
        replies: comment.replies ? comment.replies.map(transformCommentToView) : undefined,
    };
}

// Batch transformation functions for arrays
export function transformVideosToView(videos: z.infer<typeof BusinessVideo>[]): z.infer<typeof VideoView>[] {
    return (videos || []).map(video => transformVideoToView(video));
}

export function transformChannelsToView(channels: z.infer<typeof BusinessChannel>[]): z.infer<typeof ChannelView>[] {
    return (channels || []).map((channel) => transformChannelToView(channel));
}

export function transformProfilesToView(profiles: z.infer<typeof BusinessProfile>[]): z.infer<typeof ProfileView>[] {
    return (profiles || []).map((profile) => transformProfileToView(profile));
}

export function transformPlaylistsToView(
    playlists: z.infer<typeof BusinessPlaylist>[],
    channelMap?: Map<string, z.infer<typeof BusinessChannel>>
): z.infer<typeof PlaylistView>[] {
    return (playlists || []).map(playlist => {
        const channel = playlist.channelId && channelMap ? channelMap.get(playlist.channelId) : undefined;
        return transformPlaylistToView(playlist, channel);
    });
}

export function transformCommentsToView(comments: z.infer<typeof BusinessComment>[]): z.infer<typeof CommentView>[] {
    return (comments || []).map(transformCommentToView);
}

// Utility function for generating new entity IDs
export function generateEntityId(): string {
    return crypto.randomUUID();
}

// Utility function for generating timestamps
export function getCurrentTimestamp(): string {
    return new Date().toISOString();
}

// Helper function to create default business entity fields
export function createEntityDefaults() {
    return {
        id: generateEntityId(),
        dateCreated: getCurrentTimestamp(),
        dateModified: getCurrentTimestamp(),
    };
}

// ============================================================================
// Channel Section Transformations
// ============================================================================

import { ChannelSection, ChannelSectionView, shownName, shownNames } from '@al-ummah/shared-types';
import { hasValidSectionConsent } from './channelSectionAccess';
import { channelNameFields } from './channelName';

/**
 * Transform a channel section to its view model. `channel` (the section's
 * channel) decides whether a stored opt-in still counts (spec §6); without it
 * any stored opt-in is reported.
 */
export function transformChannelSectionToView(
    section: ChannelSection,
    channel?: { userId?: string | null } | null,
): ChannelSectionView {
    const isConsentType = section.type === 'subscribed_channels' || section.type === 'liked_videos';
    return {
        id: section.id,
        channelId: section.channelId,
        type: section.type,
        title: section.title,
        titleLocalized: section.titleLocalized,
        position: section.position,
        style: section.style,
        itemCount: section.itemCount,
        showTimestamp: section.showTimestamp,
        showChannelName: section.showChannelName,
        content: {
            videoIds: section.videoIds && section.videoIds.length > 0 ? section.videoIds : undefined,
            playlistId: section.playlistId,
            playlistIds: section.playlistIds && section.playlistIds.length > 0 ? section.playlistIds : undefined,
            channelIds: section.channelIds && section.channelIds.length > 0 ? section.channelIds : undefined,
            trailerVideoId: section.trailerVideoId,
            returningVideoId: section.returningVideoId,
        },
        ...(section.type === 'shorts' ? { sort: section.sort ?? 'latest' } : {}),
        ...(section.type === 'live_streams' ? { liveFilter: section.liveFilter ?? 'live_and_upcoming' } : {}),
        ...(section.type === 'community_posts' ? { postMode: section.postMode ?? 'latest' } : {}),
        ...(isConsentType ? { consented: channel ? hasValidSectionConsent(section, channel) : !!section.consent?.grantedBy } : {}),
        dateCreated: section.dateCreated,
        dateModified: section.dateModified,
    };
}

/**
 * Transform multiple channel sections to view models
 */
export function transformChannelSectionsToView(
    sections: ChannelSection[],
    channel?: { userId?: string | null } | null,
): ChannelSectionView[] {
    return sections.map((section) => transformChannelSectionToView(section, channel));
}

/** pendingImages without the URLs: { avatarUrl: 'checking' | 'in_review' | 'rejected' }. */
export function pendingImageStatus(pending: Record<string, { status?: string }>): Record<string, string> {
    return Object.fromEntries(Object.entries(pending).map(([field, p]) => [field, String(p?.status ?? 'checking')]));
}
