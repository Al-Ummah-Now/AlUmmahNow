import { can, channelRoleOf } from "@al-ummah/shared-types";
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Channel, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import Queue, { MessageType } from "../../lib/queue";
import { logger } from '../../lib/logger';
import { inBackground, notifyUser } from '../../lib/websocket-notify';
import { AuthenticatedRoute, AppContext } from "../../base";
import { changeSubscription } from "../../lib/subscription-store";
import { channelNameParams } from "../../lib/channelName";
import { firstIn30Days } from '../../middleware/rate-limit';

const SubscriptionStatusResponse = z.object({
	success: z.boolean(),
	result: z.object({
		channelId: z.string(),
		isSubscribed: z.boolean(),
		subscriberCount: z.number(),
	}),
});

export class SubscriptionCreate extends AuthenticatedRoute {
	schema = {
		tags: ["Subscriptions"],
		summary: "Subscribe to a channel",
		description: "Subscribes the caller's current identity: the channel in the channelId header when one is active, otherwise the member themselves (no channel needed). Idempotent: 200 when already subscribed, 201 when created.",
		request: {
			params: z.object({
				id: Str({ description: "Channel ID" }),
			}),
			headers: z.object({
				// A missing header reaches the schema as null (#1139)
				channelId: Str({ description: "The caller's active channel to subscribe as; omit to subscribe as yourself (no channel needed)" }).optional().nullable(),
			}),
		},
		responses: {
			"201": {
				description: "Subscription created successfully",
				content: {
					"application/json": {
						schema: SubscriptionStatusResponse,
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
			"403": {
				description: "The channelId header is not one of the caller's channels",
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
		const data = await this.getValidatedData<typeof this.schema>();
		const { id } = data.params;
		const userId = this.getUserId(c);
		const channelId = data.headers.channelId || null;
		type ChannelType = z.infer<typeof Channel>;

		try {
		// Load the TARGET channel (route param), not the subscriber's channel (header)
		const repository = new R2Repository<ChannelType>(c.env.channels);
		const channel = await repository.getObject(id);
		if (!channel) {
			return c.json({ success: false, error: "Object not found" }, 404);
		}

			if (id === channelId) {
				return c.json({ success: false, error: "Cannot subscribe to your own channel" }, 400);
			}

			// A member never subscribes to their own channel (as themselves or as another of their channels)
			if (!channelId && channel.userId === userId) {
				return c.json({ success: false, error: "Cannot subscribe to your own channel" }, 400);
			}

			// With a channel active, a member subscribes as that channel (one they own or hold
			// channel.speak on, matching channelIdMiddleware); without one, as themselves.
			if (channelId) {
				const subscriberChannel = await repository.getObject(channelId);
				if (!subscriberChannel || !can(channelRoleOf(subscriberChannel as never, userId), 'channel.speak')) {
					return c.json({ success: false, error: "You can only subscribe as one of your own channels" }, 403);
				}
			}

			logger.debug('[SubscriptionCreate] Subscribing', { targetChannelId: id, userId, as: channelId ? 'channel' : 'user', subscriberChannelId: channelId });
			// Atomic in D1 (SCALABILITY-AUDIT AV-4): concurrent subscribers all count
			const change = await changeSubscription(c.env, { ...channel, id }, { userId, channelId }, 'add');
			if (!change) {
				return c.json({ success: false, error: "Object not found" }, 404);
			}
			const result = { channelId: id, isSubscribed: true, subscriberCount: change.subscribers };
			if (!change.changed) {
				return c.json({ success: true, result }, 200);
			}

			const queue = new Queue(c.env.queue);
			await queue.send(MessageType.Subscribe, {
				subscriptionId: change.subscriptionId,
				targetChannelId: id,
				subscriberChannelId: channelId,
				subscriberType: channelId ? 'channel' : 'user',
				userId: userId,
				timestamp: new Date().toISOString(),
			});

			// Tell the subscribed-to channel's owner (after the response), once per person and channel in 30 days:
			// someone who leaves and comes back is not news. Live and stored notice alike; the counts are above.
			inBackground(c, 'new-subscriber', async () => {
				if (channel.userId && channel.userId !== userId && (await firstIn30Days(c.env.SEARCH_DB, userId, `notice.new_subscriber:${id}`))) {
					await notifyUser(c.env, channel.userId, {
						notificationType: 'subscription',
						notificationKey: 'newSubscriber',
						params: channelNameParams(channel),
						actionUrl: `/channels/${id}`,
					});
				}
			});

			return c.json({ success: true, result }, 201);
		} catch (error) {
			logger.error("Error creating Subscription:", error);
			return c.json({ success: false, error: "Error creating Subscription" }, 500);
		}
	}
}
