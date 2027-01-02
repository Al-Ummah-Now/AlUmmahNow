import { forManager } from './liveSession';
import { AuthenticatedRoute, AppContext } from "../../base";
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { LiveStream as BusinessLiveStream, ResponseError } from "../../lib/types";
import { LiveStreamUpdateInput } from "../../lib/model/input";
import { canManageLiveStream, ownerOfRecord } from "../../lib/channelAccess";
import { LiveStreamView } from "../../lib/model/view";
import { rethrowBusy, NonVideoRepository } from "../../lib/r2Repo";
import { addAuthToSchema } from "../../lib/openapi-auth";
import Queue, { MessageType } from "../../lib/queue";
import { eventTagRefused, shownEventType, switchOn } from '../../lib/live/events';
import { STREAM_FIELDS, pick, type StreamAnswerField } from '../../lib/answerFields';
import { logger } from '../../lib/logger';
import { inBackground } from "../../lib/websocket-notify";
import { announceLiveStarted } from "../../lib/notification-events";
import { CHANNEL_SUSPENDED_CODE } from "../../middleware/auth";
import { hasSuspensionHolds, liveStreamIsFrozen } from "../../lib/admin/frozen";
import { apiError } from '../../lib/api-error';
import { cancelPremiere, isPremiere, premiereTimeProblem } from '../../lib/live/premieres';
import { streamIsRemoved } from '../../lib/live/streams';
import { PUBLIC_DISLIKES_COUNT } from "../../lib/reactions";
import { isMadeForKids } from '@al-ummah/shared-types';
import { executionCtxOf } from '../../lib/channelComments';
import { tellCollaborators } from '../../lib/collaborationNotices';
import { channelSuspendedError } from '../../lib/brand';

export class LiveStreamUpdate extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ["Live Streams"],
		summary: "Update Live Stream Status",
		description: "🔒 **Authentication Required**: This endpoint requires a valid JWT token. Update live stream status, start/stop streaming, or modify stream settings.",
		request: {
			params: z.object({
				id: Str({ description: "Live Stream ID" }),
			}),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
			body: {
				content: {
					"application/json": {
						schema: LiveStreamUpdateInput,
					},
				},
			},
		},
		responses: {
			"200": {
				description: "Returns the updated live stream",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean().default(true),
							result: z.object({
								stream: LiveStreamView,
							}),
						}),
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
			"401": {
				description: "Unauthorized - missing or invalid authentication token",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"403": {
				description: "Forbidden - insufficient permissions to modify this stream",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"404": {
				description: "Live stream not found",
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
	});

	async handle(c: AppContext) {
		// Get validated data
		const request = await this.getValidatedData<typeof this.schema>();

		const { id } = request.params;
		const { channelId } = request.headers;
        const userId = this.getUserId(c);
		const updateData = request.body;

		try {
			const bucket = c.env.videos;
			type LiveStreamType = z.infer<typeof BusinessLiveStream>;
			const repository = new NonVideoRepository<LiveStreamType>(bucket);

			// Get existing live stream
			const existingStream = await repository.getObject(`livestream:${id}`);
			if (!existingStream) {
				return c.json(
					{
						success: false,
						error: "Live stream not found",
					},
					404
				);
			}

			// The owner, or a channel member with live.manage (docs/specs/CHANNEL-ROLES.md)
			const mayManage = await canManageLiveStream(c.env as never, existingStream, userId);
			if (!mayManage) {
				return c.json(
					{
						success: false,
						error: "Insufficient permissions to modify this stream",
					},
					403
				);
			}

			// A stream held by an admin (suspended channel, banned owner) cannot be
			// updated or started, whatever headers the request carries
			if (await liveStreamIsFrozen(c.env, existingStream as Record<string, unknown>)) {
				return c.json(
					{
						success: false,
						code: CHANNEL_SUSPENDED_CODE,
						error: channelSuspendedError(c.env),
					},
					403
				);
			}

			if (updateData.eventType) {
				const ownerId = await ownerOfRecord(c.env as never, existingStream);
				const tagRefused = await eventTagRefused(c, ownerId, updateData.eventType);
				if (tagRefused) return tagRefused;
			}

			// A premiere (wiki E17) starts and ends on its own routes, and its video's visibility is its own
			if (isPremiere(existingStream)) {
				if ((updateData.status !== undefined && updateData.status !== 'cancelled') || updateData.isPrivate === true || (updateData.status === 'cancelled' && updateData.scheduledStartTime !== undefined)) return apiError(c, 400, 'premiere_fixed');
				if (updateData.scheduledStartTime !== undefined && premiereTimeProblem(updateData.scheduledStartTime, Date.now())) return apiError(c, 400, 'premiere_bad_time');
				if (updateData.scheduledStartTime !== undefined) updateData.scheduledStartTime = new Date(updateData.scheduledStartTime).toISOString();
				if (updateData.status === 'cancelled') {
					const { outcome } = await cancelPremiere(c.env as never, id, 'owner');
					if (outcome === 'started') return apiError(c, 409, 'premiere_started');
				}
			}

			// Update the stream on the fresh copy with a conditional write
			// (SCALABILITY-AUDIT AV-3)
			let previousStatus = existingStream.status;
			let wasPrivate = existingStream.isPrivate === true;
			let wasForKids = false;
			const { data: updatedStream, rejected } = await repository.updateObjectOrReject<true | 'premiere_started' | 'removed'>(`livestream:${id}`, (fresh) => {
				// The stream's owner and channel never change under an update
				if (fresh.userId !== existingStream.userId || fresh.channelId !== existingStream.channelId || hasSuspensionHolds(fresh as Record<string, unknown>)) return { reject: true };
				// Not put on air (and announced) while a moderator has it hidden
				if (updateData.status === 'live' && streamIsRemoved(fresh)) return { reject: 'removed' };
				// Moved only while it waits
				if (isPremiere(fresh) && updateData.scheduledStartTime !== undefined && fresh.status !== 'scheduled') return { reject: 'premiere_started' };
				previousStatus = fresh.status;
				wasPrivate = fresh.isPrivate === true;
				wasForKids = isMadeForKids(fresh as never);
				Object.assign(fresh, updateData, { dateModified: new Date().toISOString() });

				// Handle status changes
				if (updateData.status === 'live' && !fresh.actualStartTime) {
					fresh.actualStartTime = new Date().toISOString();
				}
				if (updateData.status === 'ended' && !fresh.actualEndTime) {
					fresh.actualEndTime = new Date().toISOString();
				}
				return true;
			});
			if (!updatedStream) {
				return c.json({ success: false, error: "Live stream not found" }, 404);
			}
			if (rejected === 'premiere_started') return apiError(c, 409, 'premiere_started');
			if (rejected === 'removed') return apiError(c, 403, 'live_stream_removed');
			if (rejected) {
				return c.json({ success: false, error: "Insufficient permissions to modify this stream" }, 403);
			}

			// Went live, or was opened to everyone while live: tell subscribers (Story 29.10; processor de-duplicates per stream).
			// Never of a private stream: its title and link are its team's
			if (updatedStream.status === 'live' && !updatedStream.isPrivate && (previousStatus !== 'live' || wasPrivate)) {
				inBackground(c, 'live-started', () =>
					announceLiveStarted(c.env, { id, channelId: updatedStream.channelId || channelId, userId, title: updatedStream.title, madeForKids: (updatedStream as { madeForKids?: boolean }).madeForKids }),
				);
			}

			// The channels credited on its recording agreed to another audience (AUN-958), as for a video
			if (wasForKids !== isMadeForKids(updatedStream as never)) {
				inBackground(c, 'collaborators-told', () => tellCollaborators(c.env as never, 'stream', id, 'audience_changed', userId, executionCtxOf(c)));
			}

			// Send queue message for live stream update
			const queue = new Queue(c.env.queue);
			await queue.send(MessageType.LiveStreamUpdate, {
				liveStreamId: id,
				userId,
				channelId,
				timestamp: new Date().toISOString(),
				status: updatedStream.status,
			});

			// Transform to view model for response
			const streamView = {
				...(pick(updatedStream, STREAM_FIELDS) as Pick<LiveStreamType, StreamAnswerField & keyof LiveStreamType>),
				// Only those who manage the stream reach here
				...(updatedStream.playbackUrl ? { playbackUrl: await forManager(c, updatedStream, true, updatedStream.playbackUrl) } : {}),
				...(updatedStream.vodUrl ? { vodUrl: await forManager(c, updatedStream, true, updatedStream.vodUrl) } : {}),
				eventType: shownEventType(updatedStream, await switchOn(c, 'liveEvents')),
				likesCount: updatedStream.likes?.length || 0,
				dislikes: [],
				dislikesCount: PUBLIC_DISLIKES_COUNT,
				commentsCount: updatedStream.comments?.length || 0,
				duration: updatedStream.actualEndTime && updatedStream.actualStartTime 
					? Math.floor((new Date(updatedStream.actualEndTime).getTime() - new Date(updatedStream.actualStartTime).getTime()) / 1000)
					: undefined,
				// Keep streaming credentials for owner
				streamKey: updatedStream.streamKey, // Keep for owner
				rtmpUrl: updatedStream.rtmpUrl, // Keep for owner
			};

			return {
				success: true,
				result: { stream: streamView },
			};
		} catch (error) {
			rethrowBusy(error);
			logger.error("Error updating live stream:", error);
			return c.json(
				{
					success: false,
					error: "Failed to update live stream",
				},
				500
			);
		}
	}
}