import { OptionalAuthRoute, AppContext } from "../../base";
import { forManager, liveRecordingWithheld, recordingHidden } from './liveSession';
import { isPremiere } from '../../lib/live/premieres';
import { Num, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { LiveStream as BusinessLiveStream, PaginationResponse, ResponseError } from "../../lib/types";
import { LiveStreamView } from "../../lib/model/view";
import R2Repository, { NonVideoRepository, rethrowBusy } from "../../lib/r2Repo";
import { logger } from '../../lib/logger';
import { scanFill } from '../../lib/listFill';
import { scheduleOwnershipHeal, streamListIds, waitUntilOf } from '../../lib/search/ownership';
import { isIndexPageCursor, pageFromIndex } from '../../lib/search/indexPage';
import { PUBLIC_DISLIKES_COUNT } from "../../lib/reactions";
import { LIVE_EVENT_TYPES, LIVE_STREAM_KINDS, can, matchesSearchText } from "@al-ummah/shared-types";
import { channelNameFields, type ChannelNameFields, type NamedChannel } from '../../lib/channelName';
import { subscribedChannelIds } from '../../lib/subscription-store';
import { loadChannelRecord, type ChannelAccessEnv, ownedChannelIds, ownsRecord, requestChannels, roleOnChannel } from "../../lib/channelAccess";
import { apiError } from '../../lib/api-error';
import { featureOff } from '../../lib/features/off';
import { reminderCounts, shownEventType, switchOn } from '../../lib/live/events';

type Named = { title?: string; titleLocalized?: Record<string, string | null>; description?: string; tags?: string[] };

/** The names of a stream's channel, in every language it has; none when it cannot be read. */
async function namesOf(channels: ChannelAccessEnv, channelId?: string | null): Promise<Partial<ChannelNameFields>> {
	const channel = channelId ? await loadChannelRecord(channels, channelId).catch(() => null) : null;
	return channel ? channelNameFields(channel as NamedChannel) : {};
}

function saysAll(q: string, stream: Named, channel: Partial<ChannelNameFields>): boolean {
	return matchesSearchText(q, stream.title, ...Object.values(stream.titleLocalized ?? {}), stream.description, ...(stream.tags ?? []), channel.channelName, ...Object.values(channel.channelNameLocalized ?? {}));
}

/** The channels the member is subscribed to, as their subscription feed reads them. */
async function followedChannels(c: AppContext, userId: string): Promise<string[]> {
	const profile = await new R2Repository<{ subscribedTo?: string[] }>(c.env.profiles).getObject(userId);
	return subscribedChannelIds(c.env.NOTIFICATIONS_DB, userId, profile?.subscribedTo);
}

export class LiveStreamsList extends OptionalAuthRoute {
	schema = {
		tags: ["Live Streams"],
		summary: "List Live Streams",
		description: "Get a paginated list of live streams. Public endpoint that returns both scheduled and active streams. With `status=live`: `q` narrows them to those whose title, description, tags or channel say every word (the live part of a search), and `subscribed=true` to public ones of the channels the caller is subscribed to.",
		request: {
			headers: z.object({
				channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
			}),
			query: z.object({
				cursor: z.string().optional().openapi({ example: "" }),
				limit: Num({ default: 9 }).openapi({ example: 9 }),
				status: z.enum(['scheduled', 'live', 'ended', 'cancelled']).optional().describe("Filter by stream status"),
				channelId: z.string().optional().describe("Filter by channel ID"),
				kind: z.enum(LIVE_STREAM_KINDS).optional().describe("Live streams or premieres only"),
				eventType: z.enum(LIVE_EVENT_TYPES).optional().describe("Streams with this event tag (404 feature_off while event tags are off)"),
				q: Str({ description: "Search text, matched as in GET /api/search. Only with status=live" }).max(200).optional(),
				subscribed: z.enum(['true', 'false']).optional().describe("true: only public streams of channels the caller is subscribed to. Only with status=live, signed in"),
			}),
		},
		responses: {
			"200": {
				description: "Returns paginated list of live streams",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean().default(true),
							result: PaginationResponse.extend({
								data: z.array(LiveStreamView),
							}),
						}),
					},
				},
			},
			"400": {
				description: "Bad request - invalid query parameters",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"401": {
				description: "`subscribed=true` without signing in",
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
		const { cursor = "", limit = 9, status, channelId, kind, eventType } = request.query;
		const q = request.query.q?.trim() || undefined;
		const subscribed = request.query.subscribed === 'true';
		// Few are on air at once, so their records are read to match them; every stream ever made is not
		if ((q || subscribed) && status !== 'live') return apiError(c, 400, 'bad_request');
		if (subscribed && !c.get('auth')?.userId) return apiError(c, 401, 'unauthorized');

		const eventsOn = await switchOn(c, 'liveEvents');
		if (eventType && !eventsOn) return featureOff(c, 'liveEvents');

		try {
			const bucket = c.env.videos;
			type LiveStreamType = z.infer<typeof BusinessLiveStream>;
			const repository = new NonVideoRepository<LiveStreamType>(bucket);

			// Filled page of live streams (lib/listFill.ts): filtering a cut listing
			// returned empty pages with a cursor when the first streams were private,
			// hidden or of another status/channel.
			const auth = c.get('auth');
			// Listing one channel: a member with live.manage on it sees its streams
			// as the owner does (docs/specs/CHANNEL-ROLES.md). Resolved once.
			let channelManager = false;
			if (auth?.userId && channelId) {
				try {
					channelManager = can(await roleOnChannel(c.env as never, channelId, auth.userId), 'live.manage');
				} catch (error) {
					logger.warn('[LiveStreamsList] Channel read failed; listed as a visitor', { channelId, error: error instanceof Error ? error.message : String(error) });
				}
			}
			// The streams of the channels the viewer owns now (checked on load; the index names candidates)
			const own = new Set<string>();
			const channels = requestChannels(c);
			const owned = await ownedChannelIds(c.env as never, auth?.userId);
			const following = subscribed ? await followedChannels(c, auth!.userId) : null;
			const channelNames = (stream: { channelId?: string | null }) => namesOf(channels, stream.channelId);
			const loadStream = async (key: string): Promise<LiveStreamType | null> => {
				try {
					const stream = await repository.getObject(key);
					if (stream && q && !saysAll(q, stream, await channelNames(stream))) return null;
					if (stream && auth?.userId && (!owned || owned.has(stream.channelId) || stream.userId === auth.userId) && (await ownsRecord(channels, stream, auth.userId))) own.add(stream.id);
					return stream;
				} catch (error) {
					logger.error(`Error loading stream ${key}:`, error);
					return null;
				}
			};
			const managesStream = (stream: { id: string; channelId?: string | null }) =>
				!!auth && (own.has(stream.id) || (channelManager && stream.channelId === channelId));
			// A scheduled premiere is its team's only while premieres are off (wiki E17 §3.1)
			const premieresOn = await switchOn(c, 'livePremieres');
			const isListed = (stream: LiveStreamType | null): stream is LiveStreamType => {
				if (!stream) return false;
				if (status && stream.status !== status) return false;
				if (channelId && stream.channelId !== channelId) return false;
				// What a member follows is what the channel shows everyone: nothing private or hidden, on their own channel either
				if (following && (stream.isPrivate || (stream as { isHidden?: boolean }).isHidden || !following.includes(stream.channelId))) return false;
				if (kind && isPremiere(stream) !== (kind === 'premiere')) return false;
				if (eventType && shownEventType(stream, true) !== eventType) return false;
				const isOwner = managesStream(stream);
				// Hidden streams (suspended channel, banned owner, moderation) reach their owner only
				if ((stream as { isHidden?: boolean }).isHidden && !isOwner) return false;
				if (!isOwner && !premieresOn && isPremiere(stream) && stream.status === 'scheduled') return false;
				// Private streams only for their owner
				if (stream.isPrivate && !isOwner) return false;
				// A recording held for review or rejected (VR9) is listed for its owner only
				if (!isOwner && liveRecordingWithheld(stream as never)) return false;
				return true;
			};
			// Live first, then newest: one keyset page of the ownership index (kind 'stream').
			// Visibility is filtered in SQL and re-checked on each loaded stream (isListed).
			const indexed = await pageFromIndex<LiveStreamType>({
				cursor,
				sort: 'live-first',
				limit,
				fetch: (after, pageLimit, offset) => streamListIds(c.env as never, {
					channelId: channelId || null, status, kind, eventType, limit: pageLimit, after, offset,
					viewerId: following ? null : auth?.userId ?? null, manageChannel: channelManager && !following,
					...(following ? { channelIds: following } : {}),
				}),
				load: (id) => loadStream(`livestream:${id}`),
				isListed,
			});
			let streams: LiveStreamType[];
			let nextCursor: string;
			if (indexed) {
				streams = indexed.items;
				nextCursor = indexed.cursor;
				if (indexed.incomplete && !cursor) scheduleOwnershipHeal(c.env as never, waitUntilOf(c as never), 'stream');
			} else {
				// Without an index (a local run): the filled bucket scan
				const scan = await scanFill<LiveStreamType>({
					bucket,
					cursor: isIndexPageCursor(cursor) ? null : cursor,
					limit,
					prefix: "livestream:",
					load: loadStream,
					isListed,
					label: 'LiveStreamsList',
				});
				streams = scan.items;
				nextCursor = scan.cursor;
			}

			const reminders = await reminderCounts(c, streams.map((s) => s.id));
			// Transform to view models
			const streamViews = await Promise.all(streams.map(async ({ review, reviewShadow: _rs, reviewSessionId: _ri, liveAgainSessionId: _la, createdBy, ...stream }: LiveStreamType & { review?: unknown; reviewShadow?: unknown; reviewSessionId?: unknown; liveAgainSessionId?: unknown; createdBy?: string }) => ({
				...stream,
				...(await channelNames(stream)),
				eventType: shownEventType(stream, eventsOn),
				reminderCount: reminders.get(stream.id) ?? 0,
				// Which video a premiere shows is its team's unless it is on or over (wiki E17)
				...(!managesStream(stream) && stream.status !== 'live' && stream.status !== 'ended' ? { premiereVideoId: undefined } : {}),
				...(managesStream(stream) ? {} : { aiHold: undefined }),
				// Who created it (a channel member) is for those who manage the channel's live
				...(managesStream(stream) && createdBy ? { createdBy } : {}),
				// The recording's review is the owner's (Studio); a held recording's URL is theirs only (VR9)
				...(managesStream(stream) && review ? { review } : {}),
				// What is not open to everyone plays for its managers only, with a signed URL
				...(stream.playbackUrl ? { playbackUrl: await forManager(c, { ...stream, review, liveAgainSessionId: _la }, managesStream(stream), stream.playbackUrl) } : {}),
				...(recordingHidden({ review }, managesStream(stream)) ? { vodUrl: null } : stream.vodUrl ? { vodUrl: await forManager(c, { ...stream, review, liveAgainSessionId: _la }, managesStream(stream), stream.vodUrl) } : {}),
				likesCount: stream.likes?.length || 0,
				dislikes: [],
				dislikesCount: PUBLIC_DISLIKES_COUNT,
				commentsCount: stream.comments?.length || 0,
				// Calculate duration if stream has ended
				duration: stream.actualEndTime && stream.actualStartTime 
					? Math.floor((new Date(stream.actualEndTime).getTime() - new Date(stream.actualStartTime).getTime()) / 1000)
					: undefined,
				// Remove sensitive data for public view
				streamKey: undefined,
				rtmpUrl: managesStream(stream) ? stream.rtmpUrl : undefined,
			})));

			// Sort by date created (newest first) and status (live streams first)
			streamViews.sort((a, b) => {
				// Live streams first
				if (a.status === 'live' && b.status !== 'live') return -1;
				if (b.status === 'live' && a.status !== 'live') return 1;
				// Then by date created (newest first)
				return new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime();
			});

			return {
				success: true,
				result: {
					cursor: nextCursor,
					limit,
					data: streamViews,
				},
			};
		} catch (error) {
			rethrowBusy(error);
			logger.error("Error listing live streams:", error);
			return c.json(
				{
					success: false,
					error: "Failed to fetch live streams",
				},
				500
			);
		}
	}
}