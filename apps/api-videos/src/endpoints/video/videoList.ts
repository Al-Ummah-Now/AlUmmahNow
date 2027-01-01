import { can, mayBeKidsCategory, isShort, normalizeSearchText, videoSearchText, CATEGORY_SLUG_PATTERN } from "@al-ummah/shared-types";
import { Num, Str } from "../../lib/chanfana-params";
import { publicVideoFields, uploaderFields } from '../../lib/transformations';
import { string, z } from "zod";
import { Video as BusinessVideo, PaginationResponse, ResponseError } from "../../lib/types";
import { VideoView } from "../../lib/model/view";
import R2Repository from "../../lib/r2Repo";
import { VideoCategory, Channel } from "@al-ummah/shared-types";
import { OptionalAuthRoute, AppContext } from '../../base';
import { logger } from "../../lib/logger";
import { isInternalRecord, isVideoListedFor } from "../../lib/visibility";
import { mayManageContent, waitUntilOf } from "../../lib/search/ownership";
import { publicSearchCandidateIds } from "../../lib/feedIndex";
import { apiError } from "../../lib/api-error";
import { INDEX_CURSOR_PREFIX, MAX_INDEX_PAGE, channelVideosFromIndex, indexOffset, isIndexCursor } from "../../lib/search/channelVideoIndex";
import { scanFill } from "../../lib/listFill";
import { edgeCacheUrl, readEdgeCache, writeEdgeCache } from "../../lib/edge-cache";
import { FIRST_PAGE_TTL_SECONDS, videoListGeneration } from "../../lib/videoListCache";
import { PUBLIC_DISLIKES_COUNT } from "../../lib/reactions";
import { channelNameFields } from '../../lib/channelName';
import { publicCommentsCount } from '../../lib/comments';
import { listedVideoReader, type ListedRow } from '../../lib/listedVideos';
import { loadChannelRecord, ownsRecord, requestChannels, roleOnRecord } from '../../lib/channelAccess';
import { showsCredits } from '../../lib/credits';

type VideoSort = "date" | "views" | "title" | "likes";
type VideoFilter = "all" | "public" | "private" | "live";

/** Index orders matching /api/videos sorts; title and likes are sorted in memory. */
const INDEX_SORT: Partial<Record<VideoSort, "latest" | "popular">> = { date: "latest", views: "popular" };

/** Index flags matching the /api/videos `filter` parameter. */
const INDEX_FILTER: Record<VideoFilter, { isPublic?: boolean; liveOnly?: boolean }> = {
	all: {},
	public: { isPublic: true },
	private: { isPublic: false },
	live: { liveOnly: true },
};

/** The search text as compared: trimmed, NFKC, lower case; null when empty. */
export function normalizeTitleQuery(q: string | null | undefined): string | null {
	const text = (q ?? "").normalize("NFKC").trim().toLocaleLowerCase();
	return text ? text : null;
}

/**
 * Whether the video's title (or one of its translations) contains `query` (normalizeTitleQuery): the rule of the
 * index's search_text (videoSearchText). Text of signs only has no such form and is looked for as it stands.
 */
export function titleMatches(video: { title?: string | null; titleLocalized?: unknown }, query: string): boolean {
	const folded = normalizeSearchText(query);
	if (folded) return videoSearchText(video).includes(folded);
	const titles = [video.title, ...Object.values((video.titleLocalized && typeof video.titleLocalized === "object" ? video.titleLocalized : {}) as Record<string, unknown>)];
	return titles.some((title) => typeof title === "string" && title.normalize("NFKC").toLocaleLowerCase().includes(query));
}

export class VideosList extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "List Videos",
		description: "🔓 **Authentication Optional**: This endpoint works without authentication but returns additional private videos when authenticated with a valid JWT token in the Authorization header (Bearer <token>).",
		request: {
			query: z.object({
				limit: Num({
					description: "Limit the number of videos to return",
					default: 9,
				}),
				cursor: string().describe("The last cursor returned from the previous request").optional(),
				sort: z.enum(["date", "views", "title", "likes"]).optional().default("date").describe("Sort order for videos"),
				filter: z.enum(["all", "public", "private", "live"]).optional().default("all").describe("Filter videos by type"),
				channelId: Str({ description: "Only this channel's videos. Visitors also get the public videos it is credited on (sorted by date or views, without `category`), unless the channel turned that off for its tabs; its team gets its own videos" }).optional().nullable(),
				category: z.string().regex(CATEGORY_SLUG_PATTERN).optional().describe("Filter by video category (e.g., 'quran_recitation', 'islamic_history')"),
				format: z.enum(["video", "short"]).optional().describe("Only Shorts (`short`) or everything but Shorts (`video`)"),
				q: Str({ description: "Only videos whose title contains this text (any language, case-insensitive). A page can come back short with a cursor: keep following it. With a channel: any part of the title, whatever its Arabic marks and hamzas, the caller's own videos that are not public included. Without a channel: a search of public videos only (the first 200 matches in list order), at least 2 characters, every word and the last one by its start; rate limited like `/api/videos/search`, 503 `search_unavailable` while the search index cannot answer." }).max(200).optional(),
			}),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Returns a list of videos",
				content: {
					"application/json": {
						schema: PaginationResponse.extend({ data: z.array(VideoView) }),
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
			"429": {
				description: "Too many title searches without a channel",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"503": {
				description: "The search index cannot answer a title search without a channel",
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
		// Get validated data
		const request = await this.getValidatedData<typeof this.schema>();

		// Retrieve the validated parameters
		const { limit, cursor, sort, filter, channelId: queryChannelId, category, format, q } = request.query;
		const titleQuery = normalizeTitleQuery(q);
		const userId = this.getUserId(c);
		const { channelId } = request.headers;

		// Use channelId from query parameter if provided, otherwise from headers
		const filterChannelId = queryChannelId || channelId;

		// A title without a channel is a search: the same index, limits and budget as /api/videos/search
		const searchesTitles = !!titleQuery && !filterChannelId;
		if (searchesTitles && titleQuery.length < 2) {
			return apiError(c, 400, "query_too_short", { error: "Search query must be at least 2 characters long" });
		}

		// The anonymous first page is the same for every visitor and costs an R2
		// read per video, so it is reused briefly. Pages and channel views are not.
		// Keyed by the list's generation: a delete, edit or hide drops every cached variant (lib/videoListCache.ts)
		// A viewer with no channel, no video and no channel role gets that same page: the list adds only what
		// its owner or team sees (private and unfinished videos, by the same index rows; why one failed) (#864)
		const isGeneralFirstPage = !filterChannelId && !cursor && !titleQuery;
		const [manages, generation] = isGeneralFirstPage
			? await Promise.all([!!userId && mayManageContent(c.env as never, userId), videoListGeneration(c.env)])
			: [false, ""];
		const firstPageCacheUrl = isGeneralFirstPage && !manages
			? edgeCacheUrl(c.req.url, `videos/v1/first-page/${generation}/${limit}/${sort}/${filter}/${category || "_"}/${format || "_"}`)
			: null;
		if (firstPageCacheUrl) {
			const cached = await readEdgeCache<PaginationResponse<Record<string, unknown>>>(firstPageCacheUrl);
			if (cached) return cached;
		}

		// Implement your own object list here
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof BusinessVideo>;
		const repository = new R2Repository<VideoType>(bucket);
		// Made first: it asks for the visibility marks, which then come beside the reads below. A title search reads its records itself
		const readListed = searchesTitles ? null : listedVideoReader<VideoType>({ env: c.env as never, requestUrl: c.req.url, waitUntil: waitUntilOf(c as never) });
		const commentsCounts = new WeakMap<VideoType, number>();
		const sortsInMemory = !INDEX_SORT[sort as VideoSort];
		
		// Whose private videos this caller sees: their own, or, while acting as the
		// filtered channel with a role allowing it (channelIdMiddleware resolved
		// it from the channel record), that channel owner's
		const actingRole = c.get('channelRole');
		const actsAsChannel = !!filterChannelId && channelId === filterChannelId && !!actingRole && actingRole !== 'owner' && can(actingRole, 'video.view_private');
		// Theirs is decided by the channel of now (lib/channelAccess.ts), never by the account a record names
		const channelsNow = requestChannels(c);
		const isTheirs = async (video: VideoType) => (actsAsChannel && video.channelId === filterChannelId) || (await ownsRecord(channelsNow, video, userId));
		const seesAllOfChannel = !!filterChannelId && (actsAsChannel || (await ownsRecord(channelsNow, { channelId: filterChannelId }, userId)));

		// A visitor's list of a channel holds the videos it is credited on, as its tabs do (AUN-958, R14); its team's list
		// (Studio, the pickers) its own ones. Their index has the two orders and the format; the title is asked of each record
		const actsAsIt = !!actingRole && channelId === filterChannelId;
		const withCredits = !!filterChannelId && !seesAllOfChannel && !actsAsIt && !category && (filter === "all" || filter === "public") && !!INDEX_SORT[sort as VideoSort]
			&& (await loadChannelRecord(channelsNow, filterChannelId).then((channel) => !!channel && showsCredits(c.env, channel as never), () => false));

		// Filter videos based on privacy settings, user context, and filters
		const isVisible = (video: VideoType) => {
			// Internal records (section indexes, live streams) share the bucket
			if (isInternalRecord(video)) {
				return false;
			}

			// Filter out soft-deleted videos
			if (video.isDeleted) {
				return false;
			}

			// Filter out moderation-hidden videos
			if (video.isHidden) {
				return false;
			}

			// Apply channel filter if specified
			if (filterChannelId && video.channelId !== filterChannelId && !withCredits) {
				return false;
			}

			// Apply category filter if specified
			if (category && video.category !== category) {
				return false;
			}

			// Format and title filters (the playlist picker)
			if (format === "short" && !isShort(video)) return false;
			if (format === "video" && isShort(video)) return false;
			// (a title without a channel is matched by the search index, Arabic spellings included)
			if (titleQuery && !searchesTitles && !titleMatches(video, titleQuery)) return false;

			// Apply type filter
			if (filter === "public" && video.isPublic === false) return false;
			if (filter === "private" && video.isPublic !== false) return false;
			if (filter === "live" && !video.isLive) return false;

			return true;
		};

		// One listing rule (lib/visibility.ts): public + ready for everyone; the owner (or a channel
		// member acting with video.view_private) also sees private and processing videos
		const loadListed = async (key: string, row?: ListedRow): Promise<VideoType | null> => {
			// Its card names the channel: read beside the video (once per request), not after the slowest of them
			if (row?.channelId && !sortsInMemory) void loadChannelRecord(channelsNow, row.channelId).catch(() => null);
			// A sort in memory loads many more than it shows: asking each one's channel for the viewer's role would cost more than it saves
			const read = await readListed?.(key, sortsInMemory && userId ? undefined : row);
			if (!read) return null;
			// The people of its channel see more of it than is kept for everyone (lib/listedVideos.ts)
			const whole = read.kept && !!userId && (await roleOnRecord(channelsNow, read.video, userId).catch(() => "unread")) !== null;
			const video = whole ? await repository.getObject(key) : read.video;
			if (video && !whole) commentsCounts.set(video, read.commentsCount);
			if (!video || !isVisible(video)) return null;
			if (isVideoListedFor(video, false)) return video;
			return isVideoListedFor(video, await isTheirs(video)) ? video : null;
		};

		// Of another channel only as a credit, for everyone alike: a credit opens no private video. The scan knows no credits
		const isOwnListed = (video: VideoType | null): video is VideoType => !!video && (!withCredits || video.channelId === filterChannelId);

		const compareVideos = (a: VideoType, b: VideoType) => {
			switch (sort) {
				case "views":
					return (b.views || 0) - (a.views || 0);
				case "title":
					return (a.title || "").localeCompare(b.title || "");
				case "likes":
					return (b.likes?.length || 0) - (a.likes?.length || 0);
				default:
					return new Date(b.dateCreated || 0).getTime() - new Date(a.dateCreated || 0).getTime();
			}
		};

		/** Public videos whose title matches, from the search index; null when it cannot answer. Never the bucket. */
		const searchTitles = async (): Promise<{ videos: VideoType[]; cursor: string } | null> => {
			// The caller's own videos that are not public are found with channelId
			const ids = filter === "private" ? [] : await publicSearchCandidateIds(c.env, titleQuery ?? undefined, {
				titleOnly: true,
				order: sort === "views" ? "views" : "date",
				...(category ? { category } : {}),
				...(format ? { format } : {}),
				...(filter === "live" ? { liveOnly: true } : {}),
			});
			if (!ids) return null;
			const size = Math.min(Math.max(Math.floor(Number(limit)) || 1, 1), MAX_INDEX_PAGE);
			const load = async (id: string) => {
				const video = await repository.getObject(id);
				return video && isVisible(video) && isVideoListedFor(video, false) ? video : null;
			};
			const start = indexOffset(cursor) ?? 0;
			// Past the last match: nothing to load, whatever the order
			if (start >= ids.length) return { videos: [], cursor: "" };
			// Title and likes have no index column: every match (at most 200) is loaded and sorted
			const all = INDEX_SORT[sort as VideoSort] ? ids.slice(start) : ids;
			const listed: VideoType[] = [];
			let consumed = 0;
			while (consumed < all.length && (all === ids || listed.length < size)) {
				const batch = all.slice(consumed, consumed + (all === ids ? 25 : Math.max(size - listed.length, 4)));
				for (const video of await Promise.all(batch.map((id) => load(id).catch(() => null)))) {
					if (all !== ids && listed.length >= size) break;
					consumed++;
					if (video) listed.push(video);
				}
			}
			if (all === ids) {
				const end = start + size;
				return { videos: listed.sort(compareVideos).slice(start, end), cursor: listed.length > end ? `${INDEX_CURSOR_PREFIX}${end}` : "" };
			}
			return { videos: listed, cursor: start + consumed < ids.length ? `${INDEX_CURSOR_PREFIX}${start + consumed}` : "" };
		};

		const filteredVideos: VideoType[] = [];
		let nextCursor = cursor;
		let source: "index" | "scan" = "scan";

		// Answered from the ownership index (D1), with or without a channel filter.
		// The bucket scan reads keys (random UUIDs) in order and sorts only the page
		// it found: a channel's videos beyond the scanned window came back as empty
		// pages, and the unfiltered list (home grid, "All videos") showed whichever
		// keys came first instead of the newest videos (#1029). A category is a column of the index.
		// While rows wait for a repair the index still answers (each record is checked when it is loaded); a D1
		// failure is a 503. The scan below is only for a run without an index (local).
		const searched = searchesTitles ? await searchTitles() : null;
		if (searchesTitles && !searched) return apiError(c, 503, "search_unavailable", { error: "Search is not available right now" });
		const indexed = searched ?? await channelVideosFromIndex<VideoType>(c.env as never, {
			channelId: filterChannelId || null,
			cursor,
			limit,
			query: {
				sort: INDEX_SORT[sort as VideoSort],
				privateFor: seesAllOfChannel ? true : (userId || null),
				...INDEX_FILTER[(filter || "all") as VideoFilter],
				...(format === "short" ? { shortsOnly: true } : format === "video" ? { notShort: true } : {}),
				...(category ? { category } : {}),
				// Asked of the index, or a match further down a long channel takes page after page of videos to reach
				...(titleQuery ? { search: normalizeSearchText(titleQuery) } : {}),
			},
			load: loadListed,
			isListed: isOwnListed,
			credits: withCredits ? { format: format === "short" ? "short" : format === "video" ? "long" : "all", isListed: (video) => isVideoListedFor(video, false) } : null,
			compare: INDEX_SORT[sort as VideoSort] ? undefined : compareVideos,
			waitUntil: waitUntilOf(c as never),
		});

		if (indexed) {
			source = "index";
			filteredVideos.push(...indexed.videos);
			nextCursor = indexed.cursor;
		} else if (mayBeKidsCategory(category) && !seesAllOfChannel) {
			// Records do not say what is suitable for kids: without the index a kids category lists nothing
			nextCursor = "";
		} else {
			// Bucket scan: keep reading until `limit` visible videos are found or the
			// bucket is exhausted (lib/listFill.ts). Filtering after cutting an R2
			// page returned `data: []` with a cursor whenever the first keys were
			// private, processing or internal records (stage, limit=1, 2026-11-11).
			const page = await scanFill<VideoType>({
				bucket,
				cursor: isIndexCursor(nextCursor) ? null : nextCursor,
				limit,
				load: loadListed,
				isListed: isOwnListed,
				label: 'VideosList',
			});
			filteredVideos.push(...page.items);
			nextCursor = page.cursor;
			filteredVideos.sort(compareVideos);
		}
		logger.debug('[VideosList] Listed videos', { channelId: filterChannelId, source, count: filteredVideos.length });
		const videos = { cursor: nextCursor };

		// Fetch channel data for all videos
		const channelIds = [...new Set(filteredVideos.map(v => v.channelId).filter(Boolean))];
		const channelMap = new Map<string, Channel>();

		if (channelIds.length > 0) {
			const channelRepo = new R2Repository<Channel>(channelsNow.channels!);

			// Fetch channels in parallel
			const channelPromises = channelIds.map(async (channelId) => {
				try {
					const channel = await channelRepo.getObject(channelId);
					if (channel) {
						channelMap.set(channelId, channel);
					}
				} catch (error) {
					logger.warn('[VideosList] Failed to fetch channel', { channelId, error });
				}
			});

			await Promise.all(channelPromises);
		}

		// Transform business videos to view models
		const transformToView = (video: VideoType) => {
			const channel = video.channelId ? channelMap.get(video.channelId) : undefined;
			return {
				...publicVideoFields(video),
				...uploaderFields(video, channel, userId),
				...channelNameFields(channel),
				channelAvatarUrl: channel?.avatarUrl,
				likesCount: video.likes?.length || 0,
				dislikesCount: PUBLIC_DISLIKES_COUNT,
				isShort: isShort(video),
				commentsCount: commentsCounts.get(video) ?? publicCommentsCount(video.comments),
			};
		};

		// Return response using R2's native cursor
		const response: PaginationResponse<ReturnType<typeof transformToView>> = {
			cursor: videos.cursor || "",
			limit,
			data: filteredVideos.map(transformToView),
		};

		// Only a visitor's request fills it: nothing worked out for a signed-in viewer is ever shared
		if (firstPageCacheUrl && !userId) writeEdgeCache(firstPageCacheUrl, response, FIRST_PAGE_TTL_SECONDS, waitUntilOf(c as never));

		return response;
	}
}
