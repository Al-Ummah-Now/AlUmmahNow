import { z } from "zod";
import { apiError } from "../../lib/api-error";
import { ResponseError } from "../../lib/types";
import { subscribedChannelIds } from "../../lib/subscription-store";
import { markAllVisited, markChannelVisited, markFeedVisited, menuOrder, subscriptionActivity } from "../../lib/subscription-activity";
import { AuthenticatedRoute, AppContext } from "../../base";

/** Channels listed in the side menu; the rest are on the manage page. */
const MENU_CHANNELS = 8;

const unavailable = { description: "Not available right now", content: { "application/json": { schema: ResponseError } } };

/** The side menu's channels: read from D1 only (no stored channel or profile is loaded). */
export class SubscriptionMenu extends AuthenticatedRoute {
	schema = {
		tags: ["Subscriptions"],
		summary: "The subscribed channels for the side menu",
		description: `Up to ${MENU_CHANNELS} channels: live first, then those with videos newer than the member's last visit, then by their newest video.`,
		responses: {
			"200": {
				description: "Channels and how many the member is subscribed to",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							data: z.array(z.object({
								id: z.string(),
								name: z.string(),
								nameLocalized: z.record(z.string(), z.string()).optional(),
								avatarUrl: z.string().optional(),
								handle: z.string().optional(),
								isLive: z.boolean(),
								hasNew: z.boolean(),
							})),
							total: z.number(),
						}),
					},
				},
			},
			"503": unavailable,
		},
	};

	async handle(c: AppContext) {
		const userId = this.getUserId(c);
		const ids = await subscribedChannelIds(c.env.NOTIFICATIONS_DB, userId, null);
		const activity = await subscriptionActivity(c.env, userId, ids);
		if (!activity) return apiError(c, 503, "index_unavailable");
		const listed = menuOrder(activity).flatMap(({ id, channel, isLive, hasNew }) => (channel ? [{ id, ...channel, isLive, hasNew }] : []));
		return c.json({ success: true, data: listed.slice(0, MENU_CHANNELS), total: ids.length }, 200);
	}
}

const VisitBody = z.discriminatedUnion("target", [
	z.object({ target: z.literal("feed") }),
	z.object({ target: z.literal("all") }),
	z.object({ target: z.literal("channel"), channelId: z.string().min(1).max(128) }),
]);

export class SubscriptionVisit extends AuthenticatedRoute {
	schema = {
		tags: ["Subscriptions"],
		summary: "Record a visit, so that only later videos are new",
		description: "`channel`: the member opened that channel's page. `all`: they marked every channel as seen. `feed`: they opened the Subscriptions page (its own last visit; the channels keep theirs).",
		request: { body: { content: { "application/json": { schema: VisitBody } } } },
		responses: {
			"200": { description: "Recorded", content: { "application/json": { schema: z.object({ success: z.boolean() }) } } },
			"503": unavailable,
		},
	};

	async handle(c: AppContext) {
		const { body } = await this.getValidatedData<typeof this.schema>();
		const userId = this.getUserId(c);
		const db = c.env.NOTIFICATIONS_DB;
		if (!db) return apiError(c, 503, "index_unavailable");
		if (body.target === "channel") await markChannelVisited(db, userId, body.channelId);
		else if (body.target === "all") await markAllVisited(db, userId);
		else await markFeedVisited(db, userId);
		return c.json({ success: true }, 200);
	}
}
