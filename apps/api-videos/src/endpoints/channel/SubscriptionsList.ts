import { Str, Int, Enumeration } from "../../lib/chanfana-params";
import { apiError } from "../../lib/api-error";
import { z } from "zod";
import { Channel, Profile, ResponseError } from "../../lib/types";
import { PublicChannelView } from "../../lib/model/view";
import { toPublicChannels } from "../../lib/public-views";
import { subscribedChannelIds } from "../../lib/subscription-store";
import {
	filterActivity,
	sortActivity,
	subscriptionActivity,
	SUBSCRIPTION_FILTERS,
	SUBSCRIPTION_SORTS,
	type ChannelActivity,
	type SubscriptionFilter,
	type SubscriptionSort,
} from "../../lib/subscription-activity";
import R2Repository from "../../lib/r2Repo";
import { logger } from '../../lib/logger';
import { AuthenticatedRoute, AppContext } from "../../base";

const MAX_PAGE_SIZE = 100;

// Response schema for subscription list
const SubscriptionsListResponse = z.object({
	success: z.boolean(),
	data: z.array(PublicChannelView.extend({
		latestVideoAt: z.string().nullable().optional().describe("The channel's newest public video (with `sort`, `filter` or `q`)"),
		isLive: z.boolean().optional().describe("Live now (with `sort`, `filter` or `q`)"),
		hasNew: z.boolean().optional().describe("A video newer than the member's last visit to the channel (with `sort`, `filter` or `q`)"),
	})),
	total: z.number().describe("Channels that match, over all pages"),
	page: z.number(),
	pageSize: z.number(),
	counts: z.object({ all: z.number(), new: z.number(), live: z.number() }).optional().describe("Channels per filter, whatever the search (with `sort`, `filter` or `q`)"),
});

export class SubscriptionsList extends AuthenticatedRoute {
	schema = {
		tags: ["Subscriptions"],
		summary: "List channels the current user is subscribed to",
		description: "Returns a paginated list of channels the authenticated user is subscribed to, using the reverse index for efficient lookup. With `sort`, `filter` or `q` each channel also says whether it is live or has new videos since the member's last visit.",
		request: {
			query: z.object({
				page: Int({ description: "Page number (1-indexed)" }).default(1),
				pageSize: Int({ description: "Number of items per page (max 100)" }).default(20),
				sort: Enumeration({ description: "oldest or recent: by when the member subscribed; activity: live first, then the newest video; name: A to Z in `lang`", values: [...SUBSCRIPTION_SORTS], required: false }),
				filter: Enumeration({ description: "Only channels with new videos, or live now", values: [...SUBSCRIPTION_FILTERS], required: false }),
				q: Str({ description: "Words of the channel's name or handle", required: false }),
				lang: Enumeration({ description: "Language of the names to sort by", values: ["en", "ar"], required: false }),
			}),
		},
		responses: {
			"200": {
				description: "List of subscribed channels",
				content: {
					"application/json": {
						schema: SubscriptionsListResponse,
					},
				},
			},
			"503": {
				description: "What is new can't be read right now: `sort`, `filter` and `q` are not available",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"404": {
				description: "Profile not found",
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
		const data = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const page = Math.max(1, data.query.page);
		const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, data.query.pageSize));
		const { q, lang } = data.query;
		const sort = data.query.sort as SubscriptionSort | undefined;
		const filter = data.query.filter as SubscriptionFilter | undefined;

		try {
			// Get user's profile to access subscribedTo array
			const profileBucket = c.env.profiles;
			type ProfileType = z.infer<typeof Profile>;
			const profileRepository = new R2Repository<ProfileType>(profileBucket);
			const profile = await profileRepository.getObject(userId);

			if (!profile) {
				return c.json(
					{
						success: false,
						error: "Profile not found",
					},
					404
				);
			}

			// D1 subscriptions plus legacy entries of channels not imported yet (AV-4/AV-6)
			const subscribedTo = await subscribedChannelIds(c.env.NOTIFICATIONS_DB, userId, profile.subscribedTo);

			// Only for callers that ask: two queries on top of the list
			let ids = subscribedTo;
			let counts: { all: number; new: number; live: number } | undefined;
			const activity = new Map<string, ChannelActivity>();
			if (sort || filter || q !== undefined) {
				const all = await subscriptionActivity(c.env, userId, subscribedTo);
				if (!all) return apiError(c, 503, "index_unavailable");
				for (const item of all) activity.set(item.id, item);
				counts = { all: all.length, new: all.filter((i) => i.hasNew).length, live: all.filter((i) => i.isLive).length };
				ids = sortActivity(filterActivity(all, filter ?? "all", q ?? ""), sort ?? "oldest", lang === "ar" ? "ar" : "en").map((i) => i.id);
			}
			const total = ids.length;

			// Calculate pagination
			const startIndex = (page - 1) * pageSize;
			const endIndex = Math.min(startIndex + pageSize, total);
			const paginatedIds = ids.slice(startIndex, endIndex);

			// Fetch channel details for each subscription
			const channelBucket = c.env.channels;
			type ChannelType = z.infer<typeof Channel>;
			const channelRepository = new R2Repository<ChannelType>(channelBucket);

			const loaded = await Promise.all(paginatedIds.map((channelId) => channelRepository.getObject(channelId).catch((err) => {
				logger.warn('Failed to fetch subscribed channel', { channelId, error: err });
				return null;
			})));
			const channels = loaded.filter((channel): channel is ChannelType => channel !== null);
			const views = await toPublicChannels(c.env.NOTIFICATIONS_DB, channels, c.env as never);

			return c.json({
				success: true,
				data: views.map((view) => {
					const item = view.id ? activity.get(view.id) : undefined;
					if (!item) return view;
					return { ...view, latestVideoAt: item.latestVideoAt === null ? null : new Date(item.latestVideoAt).toISOString(), isLive: item.isLive, hasNew: item.hasNew };
				}),
				total,
				page,
				pageSize,
				...(counts ? { counts } : {}),
			});
		} catch (error) {
			logger.error("Error listing subscriptions:", error);
			return c.json(
				{
					success: false,
					error: "Error listing subscriptions",
				},
				500
			);
		}
	}
}
