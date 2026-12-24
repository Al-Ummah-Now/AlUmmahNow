import { isShort } from "@al-ummah/shared-types";
import { OpenAPIRoute } from "chanfana";
import { Num, Str } from "../../lib/chanfana-params";
import { publicVideoFields, uploaderProcessingIssue } from '../../lib/transformations';
import { OptionalAuthRoute, AppContext } from '../../base';
import { string, z } from "zod";
import { Video as BusinessVideo, Channel as BusinessChannel, PaginationResponse, ResponseError } from "../../lib/types";
import { VideoView } from "../../lib/model/view";
import R2Repository from "../../lib/r2Repo";
import { Channel } from "@al-ummah/shared-types";
import { logger } from "../../lib/logger";
import { isVideoRemoved } from "../../lib/visibility";
import { channelsVideoIds, ownVideoIds, scheduleOwnershipHeal, waitUntilOf } from "../../lib/search/ownership";
import { loadSearchCandidates, type SearchCandidate } from "../../lib/search/videoSearchCopies";
import { publicSearchCandidateIds } from "../../lib/feedIndex";
import { FALLBACK_SCAN_OBJECTS } from "../../lib/scanBudget";
import { PUBLIC_DISLIKES_COUNT } from "../../lib/reactions";
import { channelNameFields } from '../../lib/channelName';
import { publicCommentsCount } from '../../lib/comments';
import { ownsRecord, requestChannels } from '../../lib/channelAccess';

/** Videos a channel or owner search ranks (one R2 get each at worst, below the subrequest limit). */
const INDEXED_CANDIDATES = 500;

export class VideoSearch extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "Search Videos",
		description: "🔓 **Authentication Optional**: Search videos by title, description, or tags. Returns public videos and user's private videos if authenticated. When isOwner is true, validates ownership of requested channels.",
		request: {
			query: z.object({
				q: Str({
					description: "Search query - searches in title, description, and tags",
					required: false,
				}).optional(),
				limit: Num({
					description: "Limit the number of videos to return",
					default: 9,
				}),
				cursor: string().describe("The last cursor returned from the previous request").optional(),
				sort: z.enum(["relevance", "date", "views", "title"]).optional().default("relevance").describe("Sort order for search results"),
				filter: z.enum(["all", "public", "private"]).optional().default("all").describe("Filter by video privacy"),
				channelIds: Str({
					description: "Comma-separated channel IDs to filter by",
				}).optional(),
				durationFilter: z.enum(["all", "short", "standard", "live"]).optional().default("all").describe("Filter videos by format - short (Shorts: ≤ 3 min and vertical or square, or chosen by the uploader), standard (other videos), live, or all"),
				scheduleFilter: z.enum(["all", "scheduled", "published"]).optional().default("all").describe("Filter by scheduled publish status - scheduled/publishing, published, or all"),
				isOwner: z.boolean().optional().default(false).describe("When true, validates that the user owns all specified channels"),
			}),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Returns search results for videos",
				content: {
					"application/json": {
						schema: z.object({
							query: z.string().optional(),
							totalResults: z.number(),
							searchTime: z.number(),
							cursor: z.string(),
							limit: z.number(),
							data: z.array(VideoView),
						}),
					},
				},
			},
			"400": {
				description: "Bad request - invalid search query",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"403": {
				description: "Forbidden - user doesn't own all requested channels",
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
		const startTime = Date.now();

		// Get validated data
		const request = await this.getValidatedData<typeof this.schema>();

		// Get auth context for user information
		const userId = this.getUserId(c);

		// Retrieve the validated parameters
		const {
			q: query,
			limit,
			cursor,
			sort,
			filter,
			channelIds,
			durationFilter,
			scheduleFilter,
			isOwner
		} = request.query;

		// Parse channel IDs if provided
		const channelIdList = channelIds ? channelIds.split(',').map(id => id.trim()).filter(Boolean) : [];

		// Ownership validation when isOwner is true
		if (isOwner) {
			// Ensure userId is present
			if (!userId) {
				return c.json({
					success: false,
					error: "User authentication required when isOwner is true",
				}, 403);
			}

			// If channelIds are specified, validate ownership
			if (channelIdList.length > 0) {
				const channelBucket = c.env.channels;
				type ChannelType = z.infer<typeof BusinessChannel>;
				const channelRepo = new R2Repository<ChannelType>(channelBucket);

				// Check ownership for each channel
				for (const channelId of channelIdList) {
					const channel = await channelRepo.getObject(channelId);
					if (!channel || channel.userId !== userId) {
						return c.json({
							success: false,
							error: `User does not own channel ${channelId}`,
						}, 403);
					}
				}
			}
		}

		// Validate search query if provided
		if (query && query.trim().length < 2) {
			return c.json({
				success: false,
				error: "Search query must be at least 2 characters long",
			}, 400);
		}

		// Get videos from storage
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof BusinessVideo>;
		const repository = new R2Repository<VideoType>(bucket);

		// The response `cursor` is an offset into the filtered, sorted results (see
		// pagination below), not an R2 continuation token.
		// SCALABILITY-AUDIT AV-16: candidates come from D1 (the channels' videos,
		// the owner's videos, or the best public matches); a bounded scan only
		// while those indexes are unavailable. A candidate without a current copy
		// is one R2 get, so channel and owner searches cover the newest
		// INDEXED_CANDIDATES videos.
		const channelRows = channelIdList.length > 0 ? await channelsVideoIds(c.env as never, channelIdList, INDEXED_CANDIDATES) : null;
		if (channelRows?.incomplete) scheduleOwnershipHeal(c.env as never, waitUntilOf(c as never), 'video');
		const indexedIds = channelIdList.length > 0
			? channelRows?.ids ?? null
			: isOwner && userId
				? await ownVideoIds(c.env as never, userId, { newest: INDEXED_CANDIDATES })
				: await publicSearchCandidateIds(c.env, query);
		let candidates: SearchCandidate[];
		if (indexedIds) {
			candidates = await loadSearchCandidates({ bucket, db: c.env.SEARCH_DB as never, ids: indexedIds, waitUntil: waitUntilOf(c as never) });
		} else {
			if (channelIdList.length > 0 || isOwner) scheduleOwnershipHeal(c.env as never, waitUntilOf(c as never), 'video');
			if (channelIdList.length === 0 && isOwner) scheduleOwnershipHeal(c.env as never, waitUntilOf(c as never), 'channel');
			const PAGE = 100;
			const MAX_PAGES = FALLBACK_SCAN_OBJECTS / PAGE;
			const first = await repository.listObjects(PAGE);
			const collected = [...(first.items || [])];
			let next = first.cursor;
			let pages = 1;
			while (next && pages < MAX_PAGES) {
				const page = await repository.listObjects(PAGE, next);
				collected.push(...(page.items || []));
				next = page.cursor;
				pages++;
			}
			candidates = collected.map(record => ({ key: record.id, video: record, record }));
		}
		logger.debug('[VideoSearch] Candidates loaded', { source: indexedIds ? 'index' : 'scan', candidates: candidates.length, records: candidates.filter(candidate => candidate.record).length });

		// Prepare for search scoring
		const searchTerms = query ? query.toLowerCase().trim().split(/\s+/) : [];
		const queryLower = query ? query.toLowerCase() : "";

		// Whose private videos (and, with isOwner, whose videos at all) these are: the owner of the channel now
		const channelsNow = requestChannels(c);
		const theirs = new Set<SearchCandidate>();
		const findTheirs = (some: SearchCandidate[]) => Promise.all(some.map(async (candidate) => {
			const { video } = candidate;
			if ((isOwner || video.isPublic === false) && !isVideoRemoved(video) && await ownsRecord(channelsNow, video, userId)) theirs.add(candidate);
			else theirs.delete(candidate);
		}));
		await findTheirs(candidates);

		// Filter and score videos
		const rank = () => candidates
			.filter(candidate => {
				const { video } = candidate;
				// Soft-deleted and moderation-hidden videos never appear in search
				if (isVideoRemoved(video)) {
					return false;
				}

				// Channel filtering
				if (channelIdList.length > 0 && !channelIdList.includes(video.channelId)) {
					return false;
				}

				// Privacy filter
				if (filter === "public" && video.isPublic === false) return false;
				if (filter === "private" && video.isPublic !== false) return false;

				// Format filter (shared rule: ≤ 3 min and vertical/square, or the uploader's choice)
				if (durationFilter === "short" && !isShort(video)) {
					return false;
				}
				if (durationFilter === "standard" && (isShort(video) || video.isLive)) {
					return false;
				}
				if (durationFilter === "live" && !video.isLive) {
					return false;
				}

				// Schedule filter - filter by scheduled publish status
				if (scheduleFilter !== "all") {
					const scheduledStatus = video.scheduledPublishStatus;

					if (scheduleFilter === "scheduled") {
						// Show only videos that are scheduled or currently publishing
						if (scheduledStatus !== "scheduled" && scheduledStatus !== "publishing") {
							return false;
						}
					}

					if (scheduleFilter === "published") {
						// Show only videos that are NOT scheduled or publishing
						// (i.e., they're already published or have no schedule status)
						if (scheduledStatus === "scheduled" || scheduledStatus === "publishing") {
							return false;
						}
					}
				}

				// Private videos, and every video of an owner's own search, only to whom they belong
				if (isOwner || video.isPublic === false) {
					return theirs.has(candidate);
				}

				return true;
			})
			.map(candidate => {
				const { video } = candidate;
				// Calculate relevance score
				let score = 0;

				// If no query provided, all videos get base score
				if (!query) {
					score = 1;
				} else {
					const title = (video.title || "").toLowerCase();
					const description = (video.description || "").toLowerCase();

					// Score based on exact phrase match (highest weight)
					if (title.includes(queryLower)) score += 100;
					if (description.includes(queryLower)) score += 50;

					// Score based on individual term matches
					searchTerms.forEach(term => {
						if (title.includes(term)) score += 20;
						if (description.includes(term)) score += 10;

						// Boost if term appears at beginning of title
						if (title.startsWith(term)) score += 30;
					});

					// Boost popular videos slightly, but only ones that matched:
					// boosting every video let any query match all viewed videos
					if (score > 0) score += Math.min(video.views || 0, 100) * 0.1;
				}

				return { candidate, video, score };
			})
			.filter(item => !query || item.score > 0) // Only filter by score if query is provided
			// Sort based on sort parameter
			.sort((a, b) => {
				switch (sort) {
					case "relevance":
						// If no query, fall back to date sorting
						if (!query) {
							return new Date(b.video.dateCreated || 0).getTime() - new Date(a.video.dateCreated || 0).getTime();
						}
						return b.score - a.score;
					case "date":
						return new Date(b.video.dateCreated || 0).getTime() - new Date(a.video.dateCreated || 0).getTime();
					case "views":
						return (b.video.views || 0) - (a.video.views || 0);
					case "title":
						return (a.video.title || "").localeCompare(b.video.title || "");
					default:
						if (!query) {
							return new Date(b.video.dateCreated || 0).getTime() - new Date(a.video.dateCreated || 0).getTime();
						}
						return b.score - a.score;
				}
			});

		// Apply pagination. What is shown comes from the record: the page's videos ranked by a kept copy are read,
		// and ranked again by what the record says now, until every video of the page was read.
		const startIndex = cursor ? parseInt(cursor) || 0 : 0;
		const pageOf = (ranked: ReturnType<typeof rank>) => ranked.slice(startIndex, Math.min(startIndex + limit, ranked.length));
		let scoredVideos = rank();
		for (;;) {
			const unread = pageOf(scoredVideos).map(item => item.candidate).filter(candidate => !candidate.record);
			if (unread.length === 0) break;
			const gone = new Set<SearchCandidate>();
			await Promise.all(unread.map(async (candidate) => {
				const record = await repository.getObject(candidate.key);
				if (record) candidate.video = candidate.record = record;
				else gone.add(candidate);
			}));
			candidates = candidates.filter(candidate => !gone.has(candidate));
			await findTheirs(unread.filter(candidate => !gone.has(candidate)));
			scoredVideos = rank();
		}
		const totalResults = scoredVideos.length;
		const endIndex = Math.min(startIndex + limit, totalResults);
		const paginatedVideos = pageOf(scoredVideos);

		// Fetch channel data for paginated videos
		const uniqueChannelIds = [...new Set(paginatedVideos.map(v => v.video.channelId).filter(Boolean))];
		const channelMap = new Map<string, Channel>();

		if (uniqueChannelIds.length > 0) {
			const channelRepo = new R2Repository<Channel>(channelsNow.channels!);

			// Fetch channels in parallel
			const channelPromises = uniqueChannelIds.map(async (channelId) => {
				try {
					const channel = await channelRepo.getObject(channelId);
					if (channel) {
						channelMap.set(channelId, channel);
					}
				} catch (error) {
					logger.warn('[VideoSearch] Failed to fetch channel', { channelId, error });
				}
			});

			await Promise.all(channelPromises);
		}

		// Transform to view models
		const transformToView = (video: VideoType) => {
			const channel = video.channelId ? channelMap.get(video.channelId) : undefined;
			return {
				...publicVideoFields(video),
				...uploaderProcessingIssue(video, channel, userId),
				...channelNameFields(channel),
				channelAvatarUrl: channel?.avatarUrl,
				likesCount: video.likes?.length || 0,
				dislikesCount: PUBLIC_DISLIKES_COUNT,
				isShort: isShort(video),
				commentsCount: publicCommentsCount(video.comments),
			};
		};

		// No queue message per search: the processor only logged it, and per-read
		// messages cost queue operations and processor invocations.

		const searchTime = Date.now() - startTime;
		const nextCursor = endIndex < totalResults ? endIndex.toString() : "";

		return {
			query: query || "",
			totalResults,
			searchTime,
			cursor: nextCursor,
			limit,
			data: paginatedVideos.map(item => transformToView(item.candidate.record!)),
		};
	}
}
