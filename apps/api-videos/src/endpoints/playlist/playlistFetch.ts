import { Str } from "../../lib/chanfana-params";
import { readPlaybackInputs, withPlayback } from '../../lib/media/playback';
import type { ProviderVideo } from '../../lib/media/providers';
import { z } from "zod";
import { PlaylistAnswer, Channel as BusinessChannel, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import { OptionalAuthRoute, AppContext } from "../../base";
import { transformVideoToView } from "../../lib/transformations";
import { withEffectiveComments } from "../../lib/contentFlags";
import { toPlaylistResponse, canOpenPlaylist, PlaylistType, VideoType } from "../../lib/playlists";
import { resolvePlaylistCovers, resolveViewableVideoIds, type PlaylistCover, type VideoReadCache } from "../../lib/playlistCovers";
import { logger } from "../../lib/logger";
import { canManagePlaylist } from "../../lib/playlistBulk";
import { videoViewer } from "../../lib/videoViewer";
import { playlistItems, type PlaylistItem } from "../../lib/playlistItems";
import { isSystemPlaylist } from "../../lib/library";
import { orderedPlaylist, refreshStoredOrder } from "../../lib/playlistOrder";
import { waitUntilOf } from "../../lib/search/ownership";
import { playlistSortOf } from "@al-ummah/shared-types";
import { channelNameFields } from "../../lib/channelName";
import { memoChannels } from "../../lib/channelAccess";
import { visibleChannelNamesByIds } from "../../lib/channelNames";
import { GONE_BODY, isPurged } from '../../lib/gone';
import { privateAnswer } from '../../lib/private-answer';
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from '../../lib/edge-cache';

// Upper bound on videos resolved for a single playlist page
const MAX_EXPANDED_VIDEOS = 200;

/**
 * An anonymous expanded playlist is reused on the edge this long (per colo, lib/edge-cache.ts), like
 * the anonymous first page of GET /api/videos: its R2 reads (playlist, channel, every video) are most
 * of the playlist page's time to first byte. Signed-in viewers (owners included) never read it: an
 * edit is seen at once by its author and by everyone else within the TTL. Behind it the items are kept
 * for everyone and checked on each request (lib/playlistItems.ts). Only the R2 data is
 * kept: the playback choice (R2 or Bunny, signing) still runs for each request.
 */
export const EXPANDED_PLAYLIST_TTL_SECONDS = 30;

type PlaylistBody = ReturnType<typeof toPlaylistResponse> & {
    channelName?: string;
    channelNameLocalized?: Record<string, string>;
    cover?: PlaylistCover;
    videoItems?: PlaylistItem['view'][];
};
/** What the anonymous edge entry holds: the response before playback, and each item's view + R2 state */
interface ExpandedEntry {
    /** The playlist's dateModified when the entry was built: another version is a miss */
    version: string;
    body: PlaylistBody;
    items: PlaylistItem[];
    hasOwnThumbnail: boolean;
}

/** Each item gets the one URL its player plays (lib/media/playback.ts), then the cover if the playlist has none */
function playbackFields(video: VideoType): PlaylistItem['video'] {
    const v = video as VideoType & ProviderVideo;
    return {
        id: v.id,
        userId: v.userId,
        channelId: v.channelId,
        uploadStatus: v.uploadStatus,
        playUrl: v.playUrl,
        thumbnailUrl: v.thumbnailUrl,
        thumbnailType: v.thumbnailType,
        thumbnailSource: v.thumbnailSource,
        availableResolutions: v.availableResolutions,
        bunnyLibraryId: v.bunnyLibraryId,
        isPublic: v.isPublic,
        isUnlisted: v.isUnlisted,
        isDeleted: v.isDeleted,
        isHidden: v.isHidden,
        isDraft: v.isDraft,
        markedForDeletion: v.markedForDeletion,
        scheduledPublishStatus: v.scheduledPublishStatus,
        premiereHold: v.premiereHold,
        review: v.review && { status: v.review.status },
        suspensionHolds: Array.isArray(v.suspensionHolds) && v.suspensionHolds.length ? [true] : undefined,
        csamTakedown: !!v.csamTakedown,
        r2: v.r2,
        media: v.media,
        mediaOverride: v.mediaOverride,
        readyAt: v.readyAt,
        playableAt: v.playableAt,
        bunnyRemoved: v.bunnyRemoved,
        audioTracks: v.audioTracks,
        audioPackage: v.audioPackage,
        womenBlur: v.womenBlur,
    } satisfies ProviderVideo & Record<keyof ProviderVideo, unknown>;
}

/** `kept`: the entry is from an earlier request, so its videos may have changed since */
async function finishExpanded(env: never, entry: ExpandedEntry, kept: boolean): Promise<PlaylistBody> {
    const body: PlaylistBody = { ...entry.body };
    const inputs = entry.items.length ? await readPlaybackInputs(env) : undefined;
    // After the cache, so the site's comment switch applies at once
    const views = await withEffectiveComments(env, entry.items.map(({ view }) => view));
    body.videoItems = await Promise.all(entry.items.map((item, i) => withPlayback(env, item.video, { ...views[i] }, 'playlist', inputs, kept || !!item.kept)));
    const first = entry.hasOwnThumbnail ? undefined : body.videoItems.find((video) => video.thumbnailUrl);
    if (first?.thumbnailUrl) body.cover = { videoId: first.id, thumbnailUrl: first.thumbnailUrl };
    return body;
}

export class PlaylistFetch extends OptionalAuthRoute {
    schema = {
        tags: ["Playlists"],
        summary: "Get a single playlist by id",
        request: {
            params: z.object({
                id: Str({ description: "Playlist id" }),
            }),
            query: z.object({
                includeVideos: z.enum(["true", "false"]).optional()
                    .describe("When 'true', include `videoItems`: the playlist's viewable videos in playlist order"),
            }),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
        },
        responses: {
            "200": {
                description: "Returns a single playlist if found",
                content: {
                    "application/json": {
                        schema: PlaylistAnswer,
                    },
                },
            },
            "404": {
                description: "Playlist not found",
                content: {
                    "application/json": {
                        schema: ResponseError,
                    },
                },
            },
            "400": {
                description: "Bad request - invalid input data",
                content: {
                    "application/json": {
                        schema: ResponseError,
                    },
                },
            },
            "500": {
                description: "Internal server error",
                content: {
                    "application/json": {
                        schema: ResponseError,
                    },
                },
            },
        },
    };

    async handle(c: AppContext) {
        const request = await this.getValidatedData<typeof this.schema>();
        const { id } = request.params;
        const includeVideos = request.query?.includeVideos === "true";
        const userId = this.getUserId(c);

        const repository = new R2Repository<PlaylistType>(c.env.playlists);
        const playlist = await repository.getObject(id);

        // Deleted, hidden and other users' private playlists all look "not found".
        // A private channel playlist is also shown to the channel's playlist
        // managers (owner, admins, editors: playlist.manage).
        const visible = !!playlist && (canOpenPlaylist(playlist, userId)
            || (!playlist.isDeleted && !playlist.isHidden && playlist.isPublic === false && !isSystemPlaylist(playlist) && await canManagePlaylist(c.env as never, playlist, userId)));
        if (!playlist || !visible) {
            // Purged (deleted, then removed for good): 410 (lib/gone.ts)
            if (!playlist && await isPurged(c.env as never, 'playlist', id)) return c.json(GONE_BODY, 410);
            return c.json({ success: false, error: "Playlist not found" }, 404);
        }

        // Anonymous expanded reads (the playlist page's server render) may reuse the list built for this
        // exact version of the playlist. The playlist is read and its visibility checked first, so a
        // suspension, deletion or private switch applies at once; the cached videos are at most
        // EXPANDED_PLAYLIST_TTL_SECONDS old (the video list cache's window).
        // Its items' playUrls are signed for this request
        if (includeVideos) privateAnswer(c);
        const cacheUrl = !userId && includeVideos ? edgeCacheUrl(c.req.url, `playlist-expanded-v5/${encodeURIComponent(id)}`) : null;
        const version = String(playlist.dateModified ?? playlist.dateCreated ?? '');
        if (cacheUrl) {
            const hit = await readEdgeCache<ExpandedEntry>(cacheUrl);
            if (hit && hit.version === version) return finishExpanded(c.env as never, hit, true);
        }

        const response: PlaylistBody = toPlaylistResponse(playlist);

        // Each channel is read once for the whole answer: the playlist's own, its videos', the viewer's role
        const channels = memoChannels(c.env as never).channels as R2Bucket;

        // A system playlist (Watch later) belongs to its user, not to a channel. Read alongside the
        // order and the videos below, not before them: it is one R2 round trip off the critical path.
        const channelRead = playlist.channelId && !isSystemPlaylist(playlist)
            ? new R2Repository<z.infer<typeof BusinessChannel>>(channels).getObject(playlist.channelId).catch((error) => {
                logger.warn("[PlaylistFetch] Failed to load channel", {
                    playlistId: id,
                    channelId: playlist.channelId,
                    error: error instanceof Error ? error.message : String(error),
                });
                return null;
            })
            : Promise.resolve(null);

        // The playlist's order, applied before anything is cut (automatic
        // orders sort from fresh video data; a changed order is stored back)
        const ordered = await orderedPlaylist(c.env as never, playlist);
        response.videos = ordered.ids;
        Object.assign(response, playlistSortOf(playlist));
        refreshStoredOrder(c.env as never, playlist, ordered, waitUntilOf(c as never));

        if (includeVideos) {
            const ids = ordered.ids.slice(0, MAX_EXPANDED_VIDEOS);
            const tailIds = ordered.ids.slice(MAX_EXPANDED_VIDEOS);
            const [shown, channel, viewableTail] = await Promise.all([
                playlistItems(c.env as never, playlist, ids, {
                    rows: ordered.rows,
                    known: ordered.videos,
                    sees: videoViewer({ channels }, userId),
                    build: (video) => ({ view: transformVideoToView(video), video: playbackFields(video) }),
                    waitUntil: waitUntilOf(c as never),
                }),
                channelRead,
                tailIds.length > 0 ? resolveViewableVideoIds(c.env, tailIds, userId) : Promise.resolve(new Set<string>()),
            ]);
            // Every language's name (lib/channelName.ts)
            if (channel) Object.assign(response, channelNameFields(channel));
            // Each video's own channel, not the playlist's
            const names = await visibleChannelNamesByIds(channels, shown.map(({ video }) => video.channelId), userId);
            const visibleItems = shown.map((item) => ({ ...item, view: { ...item.view, ...names.get(item.video.channelId as string) } }));
            const tailVisible = viewableTail ? tailIds.filter((vid) => viewableTail.has(vid)) : tailIds;
            const visibleIds = [...visibleItems.map(({ view }) => view.id), ...tailVisible];
            response.videos = visibleIds;
            response.videosCount = visibleIds.length;
            const entry: ExpandedEntry = {
                version,
                body: response,
                items: visibleItems,
                // The expanded list is already filtered for this viewer
                hasOwnThumbnail: !!playlist.thumbnailUrl,
            };
            logger.debug("[PlaylistFetch] Expanded playlist videos", { playlistId: id, requested: ids.length, returned: entry.items.length });
            // Stored before playback, so each later request still makes its own choice and signs its own URLs
            if (cacheUrl) writeEdgeCache(cacheUrl, entry, EXPANDED_PLAYLIST_TTL_SECONDS, waitUntilOf(c as never));
            return finishExpanded(c.env as never, entry, false);
        }

        const videoCache: VideoReadCache = new Map([...ordered.videos].map(([vid, video]) => [vid, Promise.resolve(video)]));
        const [channel, covers, viewable] = await Promise.all([
            channelRead,
            resolvePlaylistCovers(c.env, [{ ...playlist, videos: ordered.ids }], userId, videoCache),
            resolveViewableVideoIds(c.env, ordered.ids, userId, videoCache),
        ]);
        if (channel) Object.assign(response, channelNameFields(channel));
        if (viewable !== null) {
            response.videos = ordered.ids.filter((vid) => viewable.has(vid));
            response.videosCount = response.videos.length;
        }
        const cover = covers.get(id);
        if (cover) response.cover = cover;

        return response;
    }
}
