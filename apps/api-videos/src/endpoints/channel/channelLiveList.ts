import { LIVE_EVENT_TYPES, LIVE_STREAM_KINDS, can, channelRoleOf, projectLiveMetadata } from "@al-ummah/shared-types";
import { Num, Str } from "../../lib/chanfana-params";
import { string, z } from "zod";
import { Channel as BusinessChannel, PaginationResponse, ResponseError } from "../../lib/types";
import { VideoView } from "../../lib/model/view";
import R2Repository, { rethrowBusy } from "../../lib/r2Repo";
import { logger } from '../../lib/logger';
import { OptionalAuthRoute, AppContext } from "../../base";
import { waitUntilOf } from "../../lib/search/ownership";
import { PUBLIC_DISLIKES_COUNT } from "../../lib/reactions";
import { showsCredits } from '../../lib/credits';
import { channelNameFields } from '../../lib/channelName';
import { LIVE_NOW, channelLiveStreams, notStarted, premieresAreOn } from '../../lib/live/channelStreams';
import { isPremiere } from '../../lib/live/premieres';
import { shownEventType, switchOn } from '../../lib/live/events';
import type { LiveStreamRecord } from '../../lib/live/streams';
import { privateAnswer } from '../../lib/private-answer';

/** What a stream has that a video has not. */
const LiveStreamPart = z.object({
	status: z.enum(['scheduled', 'live', 'ended']),
	kind: z.enum(LIVE_STREAM_KINDS),
	scheduledStartTime: z.string().optional(),
	actualStartTime: z.string().optional(),
	actualEndTime: z.string().optional(),
	currentViewers: z.number(),
	eventType: z.enum(LIVE_EVENT_TYPES).optional().describe("Event tag, while event tags are on"),
	notStarted: z.literal(true).optional().describe("Made and not started, without a time to come: only its team gets these"),
	noRecording: z.literal(true).optional().describe("It ended and has no recording (yet): only its team gets these"),
});

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A per-language text without the languages that have none (apps read the values as text). */
function localized(value: unknown): Record<string, string> | undefined {
	const texts = value && typeof value === 'object' ? Object.entries(value).filter((entry): entry is [string, string] => isText(entry[1])) : [];
	return texts.length ? Object.fromEntries(texts) : undefined;
}

/**
 * A stream in the shape this list always had, a video's: released apps read it so and open `id` as a live stream.
 * Named fields only: encoder settings, the recording's address and a premiere's video stay out.
 */
function streamView(stream: LiveStreamRecord, eventsOn: boolean) {
	const row = projectLiveMetadata(stream.id, stream);
	const s = stream as LiveStreamRecord & {
		description?: string; dateCreated: string; dateModified: string; scheduledStartTime?: string; thumbnailUrl?: string | null; thumbnailSizes?: Record<string, string>;
		titleLocalized?: unknown; descriptionLocalized?: unknown; tags?: string[]; category?: string; language?: string; isPrivate?: boolean; madeForKids?: boolean;
		views?: number; currentViewers?: number; likes?: unknown[]; comments?: unknown[];
	};
	const seconds = s.actualStartTime && s.actualEndTime ? Math.floor((Date.parse(s.actualEndTime) - Date.parse(s.actualStartTime)) / 1000) : NaN;
	return {
		id: s.id,
		title: s.title,
		titleLocalized: localized(s.titleLocalized),
		description: s.description || undefined,
		descriptionLocalized: localized(s.descriptionLocalized),
		thumbnailUrl: s.thumbnailUrl || undefined,
		thumbnailSizes: s.thumbnailSizes || undefined,
		userId: s.userId,
		channelId: s.channelId as string,
		dateCreated: s.dateCreated,
		dateModified: s.dateModified ?? s.dateCreated,
		// The date an app shows: when it went on air
		publishedAt: s.actualStartTime || undefined,
		views: s.views ?? 0,
		availableResolutions: [] as string[],
		likesCount: s.likes?.length ?? 0,
		dislikesCount: PUBLIC_DISLIKES_COUNT,
		commentsCount: s.comments?.length ?? 0,
		isPublic: !s.isPrivate,
		isLive: true,
		isShort: false,
		...(s.madeForKids ? { madeForKids: true } : {}),
		tags: s.tags ?? [],
		category: s.category || undefined,
		language: s.language || undefined,
		duration: seconds >= 0 ? seconds : undefined,
		liveStream: {
			status: s.status as 'scheduled' | 'live' | 'ended',
			kind: isPremiere(s) ? 'premiere' as const : 'live' as const,
			scheduledStartTime: s.scheduledStartTime || undefined,
			actualStartTime: s.actualStartTime || undefined,
			actualEndTime: s.status === 'ended' ? s.actualEndTime || undefined : undefined,
			currentViewers: s.status === 'live' ? s.currentViewers ?? 0 : 0,
			eventType: shownEventType(s, eventsOn) ?? undefined,
			...(row && notStarted(row, Date.now()) ? { notStarted: true as const } : {}),
			...(row?.status === 'ended' && !row.hasRecording ? { noRecording: true as const } : {}),
		},
	};
}

export class ChannelLiveList extends OptionalAuthRoute {
	schema = {
		tags: ["Channels"],
		summary: "List Channel Live Streams",
		description: "🔓 **Authentication Optional**: A channel's live streams: live now first (newest start first), then upcoming (soonest first), then past ones with a recording (latest first). Cancelled streams, ones that never started and ones without a recording are left out. The owner and members who manage live also get private, hidden and held streams, ones not started (`liveStream.notStarted`, after the upcoming ones) and ended ones without a recording (`liveStream.noRecording`). Each item has a video's fields (`id` is the stream's: open it as a live stream) and `liveStream`, its live state. Page with `cursor` until it is empty.",
		request: {
			params: z.object({
				id: Str({
					description: "Channel ID",
					example: "e6367c19-a759-423e-be12-b52b098bce38"
				}),
			}),
			query: z.object({
				limit: Num({
					description: "Limit the number of live streams to return",
					default: 12,
				}),
				cursor: string().describe("The last cursor returned from the previous request for pagination").optional(),
				active: z.boolean().optional().describe("If true, only return currently active live streams"),
			}),
			headers: z.object({
				channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Returns a list of live streams for the channel",
				content: {
					"application/json": {
						schema: PaginationResponse.extend({ data: z.array(VideoView.extend({ liveStream: LiveStreamPart })) }),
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
			"404": {
				description: "Channel not found",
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
		const { id: channelId } = request.params;
		const { limit, cursor, active } = request.query;
		const userId = this.getUserId(c);

		logger.debug('Fetching channel live streams', {
			channelId,
			limit,
			cursor,
			active,
			userId,
			authenticated: !!userId
		});

		try {
			// Verify channel exists
			const channelBucket = c.env.channels;
			type ChannelType = z.infer<typeof BusinessChannel>;
			const channelRepo = new R2Repository<ChannelType>(channelBucket);
			const channel = await channelRepo.getObject(channelId);

			if (!channel) {
				logger.debug('Channel not found', { channelId });
				return c.json({
					success: false,
					error: `Channel ${channelId} not found`
				}, 404);
			}

			const role = channelRoleOf(channel, userId);
			// Same channel visibility rules as the Videos and Shorts tabs
			if (channel.isDeleted || channel.isHidden || (channel.isPrivate && !can(role, 'channel.view_private'))) {
				logger.debug('Channel not listable', { channelId, isDeleted: !!channel.isDeleted, isHidden: !!channel.isHidden });
				return c.json({
					success: false,
					error: 'Channel not found'
				}, 404);
			}

			const manages = can(role, 'live.manage');
			// Theirs may hold private streams: no cache keeps it for anyone else
			if (manages) privateAnswer(c);
			const [premieresOn, eventsOn, withCredits] = await Promise.all([premieresAreOn(c.env), switchOn(c, 'liveEvents'), showsCredits(c.env as never, channel)]);
			const page = await channelLiveStreams(c.env as never, {
				channelId,
				viewer: { manages, premieresOn },
				limit,
				cursor,
				...(active ? { places: [LIVE_NOW] } : {}),
				withCredits,
				waitUntil: waitUntilOf(c as never),
			});

			const response = {
				cursor: page.cursor,
				limit,
				data: page.streams.map((stream) => {
					// A recording this channel is credited on keeps its own channel's name and picture (R11)
					const shown = page.owners.get(stream.id) ?? channel;
					return { ...streamView(stream, eventsOn), ...channelNameFields(shown), channelAvatarUrl: shown.avatarUrl || undefined };
				}),
			};

			const duration = Date.now() - startTime;
			logger.debug('Successfully fetched channel live streams', {
				channelId,
				streamsCount: page.streams.length,
				hasMore: Boolean(page.cursor),
				duration
			});

			return response;
		} catch (error) {
			rethrowBusy(error);
			logger.error('Error fetching channel live streams', {
				channelId,
				error: error instanceof Error ? error.message : 'Unknown error'
			});
			return c.json({
				success: false,
				error: "Failed to fetch channel live streams"
			}, 500);
		}
	}
}
