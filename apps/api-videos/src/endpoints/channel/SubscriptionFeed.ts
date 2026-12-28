import { Num, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Channel, Profile, Video, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import { logger } from '../../lib/logger';
import { AuthenticatedRoute, AppContext } from "../../base";
import { buildFeedAfter, buildSubscriptionFeed } from "../../lib/subscriptions";
import { subscribedChannelIds } from "../../lib/subscription-store";
import { feedVisitedAt } from "../../lib/subscription-activity";
import { transformVideoToView } from "../../lib/transformations";
import { withEffectiveComments } from "../../lib/contentFlags";
import { feedCursor, feedPosition, subscriptionFeedIds, subscriptionFeedPage } from "../../lib/feedIndex";
import { isVideoPubliclyVisible } from "../../lib/visibility";
import { FALLBACK_SCAN_OBJECTS } from "../../lib/scanBudget";

/**
 * Upper bound on stored videos scanned per request. Videos live in R2 as
 * individual objects without a per-channel index, so the feed scans the
 * bucket the same way search does and filters in memory.
 */
/** Fallback scan while the search index is unavailable (SCALABILITY-AUDIT AV-16) */
const MAX_SCAN_PAGES = FALLBACK_SCAN_OBJECTS / 100;
const SCAN_PAGE_SIZE = 100;
/** Pages read for one request while every video of a page turns out to be hidden: the website takes an empty first page for an empty feed */
const MAX_EMPTY_PAGES = 5;

export class SubscriptionFeed extends AuthenticatedRoute {
	schema = {
		tags: ["Subscriptions"],
		summary: "Videos from channels the current user is subscribed to",
		description: "Returns publicly visible, published videos of subscribed channels and those these channels are credited on, newest first, each once. `cursor` is opaque: send back what the previous page gave. It holds a place in the list, so a video published, hidden or removed in between neither repeats nor skips another. A page may hold fewer than `limit` items; the list ends when `cursor` is null.",
		request: {
			query: z.object({
				limit: Num({ description: "Page size (max 100)", default: 20 }).optional(),
				cursor: Str({ description: "Cursor returned by the previous page", required: false }),
			}),
		},
		responses: {
			"200": {
				description: "A page of feed videos",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							data: z.array(z.any()),
							cursor: z.string().nullable(),
							total: z.number().optional().describe("Only with an older app's cursor (a number), and 0 without subscriptions"),
							lastVisitAt: z.string().nullable().optional().describe("When the member last opened the feed (first page only; null: never). Newer videos are new to them"),
						}),
					},
				},
			},
			"404": {
				description: "Profile not found",
				content: { "application/json": { schema: ResponseError } },
			},
		},
	};

	async handle(c: AppContext) {
		const data = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const limit = data.query.limit ?? 20;
		const cursor = data.query.cursor;

		type ProfileType = z.infer<typeof Profile>;
		type ChannelType = z.infer<typeof Channel>;
		type VideoType = z.infer<typeof Video>;

		const profile = await new R2Repository<ProfileType>(c.env.profiles).getObject(userId);
		if (!profile) {
			return c.json({ success: false, error: "Profile not found" }, 404);
		}

		// D1 subscriptions plus legacy entries of channels not imported yet (AV-4/AV-6)
		const [subscribedTo, visitedAt] = await Promise.all([
			subscribedChannelIds(c.env.NOTIFICATIONS_DB, userId, profile.subscribedTo),
			cursor ? undefined : feedVisitedAt(c.env.NOTIFICATIONS_DB, userId),
		]);
		const visit = visitedAt === undefined ? {} : { lastVisitAt: visitedAt === null ? null : new Date(visitedAt).toISOString() };
		if (subscribedTo.length === 0) {
			return { success: true, data: [], cursor: null, total: 0, ...visit };
		}

		const videoRepo = new R2Repository<VideoType>(c.env.videos);
		// From the search index: the page's ids, then those videos (R2 decides visibility)
		const pageSize = Math.min(Math.max(1, Math.floor(limit) || 20), 100);
		const load = async (ids: string[]) => (await Promise.all(ids.map((id) => videoRepo.getObject(id)))).filter((v): v is VideoType => v !== null);
		const scan = async () => {
			const scanned: VideoType[] = [];
			let scanCursor: string | undefined;
			for (let page = 0; page < MAX_SCAN_PAGES; page++) {
				const result = await videoRepo.listObjects(SCAN_PAGE_SIZE, scanCursor);
				scanned.push(...(result.items || []));
				if (!result.cursor) break;
				scanCursor = result.cursor;
			}
			return scanned;
		};
		let feed: { items: VideoType[]; nextCursor: string | null; total?: number };
		let source = 'index';
		const offset = /^\d+$/.test(cursor ?? '') ? parseInt(cursor!, 10) : 0;
		if (offset > 0) {
			// An older app in the middle of its list: by offset, as when it began
			const indexed = await subscriptionFeedIds(c.env, subscribedTo, pageSize, offset);
			if (indexed) {
				const end = offset + indexed.ids.length;
				feed = {
					items: buildSubscriptionFeed(await load(indexed.ids), subscribedTo, pageSize).items,
					nextCursor: indexed.ids.length > 0 && end < indexed.total ? String(end) : null,
					total: indexed.total,
				};
			} else {
				source = 'scan';
				feed = buildSubscriptionFeed(await scan(), subscribedTo, pageSize, cursor);
			}
		} else {
			const followed = new Set(subscribedTo);
			let after = feedPosition(cursor);
			for (let read = 1; ; read++) {
				const page = await subscriptionFeedPage(c.env, subscribedTo, pageSize, after);
				if (!page) {
					source = 'scan';
					feed = buildFeedAfter(await scan(), subscribedTo, pageSize, after);
					break;
				}
				const items = (await load(page.ids)).filter((v) => isVideoPubliclyVisible(v) && (followed.has(v.channelId) || page.credited.has(v.id)));
				feed = { items, nextCursor: page.next ? feedCursor(page.next) : null };
				if (items.length || !page.next || read === MAX_EMPTY_PAGES) break;
				after = page.next;
			}
		}

		const channelRepo = new R2Repository<ChannelType>(c.env.channels);
		const channels = new Map<string, ChannelType | null>();
		await Promise.all([...new Set(feed.items.map((v) => v.channelId))].map(async (cid) => {
			try {
				channels.set(cid, await channelRepo.getObject(cid));
			} catch (error) {
				logger.warn('[SubscriptionFeed] Failed to load channel', { channelId: cid, error: error instanceof Error ? error.message : String(error) });
				channels.set(cid, null);
			}
		}));

		const videos = feed.items.map((v) => {
			// Strip embedded engagement arrays from the response; counts are computed by the view transform
			const { comments: _comments, likes: _likes, dislikes: _dislikes, ...view } = transformVideoToView(v, channels.get(v.channelId)) as ReturnType<typeof transformVideoToView> & { likes?: unknown; dislikes?: unknown };
			return view;
		});

		logger.debug('[SubscriptionFeed] Built feed', { userId, subscriptions: subscribedTo.length, source, returned: videos.length });

		return {
			success: true,
			data: await withEffectiveComments(c.env, videos),
			cursor: feed.nextCursor,
			...(feed.total === undefined ? {} : { total: feed.total }),
			...visit,
		};
	}
}
