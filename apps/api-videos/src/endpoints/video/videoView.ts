import { OpenAPIRoute } from "chanfana";
import { Str } from "../../lib/chanfana-params";
import { constantTimeEqual, CLIENT_HEADER, DEVICE_CLASSES, TRAFFIC_SOURCES, UI_LANGUAGES, campaignOf, uiLanguageOf, normalizeReferrerHost, originOf } from "@al-ummah/shared-types";
import { OptionalAuthRoute, AppContext } from '../../base';
import { z } from "zod";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import Queue, { MessageType } from "../../lib/queue";
import { broadcastInBackground } from "../../lib/websocket-notify";
import { isVideoRemoved, isRestrictedVideo } from "../../lib/visibility";
import { normalizeEmbedOrigin } from "../../lib/embed-origin";
import { countView } from "../../lib/view-counter";
import { logger } from "../../lib/logger";
import { rankExclusion, viewerKey } from "../../lib/ranking/viewer";
import { isClosedTo } from '../../lib/videoReadAccess';
import { ownHostsOfEnv } from '@al-ummah/tenancy';

export class VideoView extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "Track Video View",
		description: "🔓 **Authentication Optional**: Track a video view for analytics. Increments view count and records analytics data.",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
			}),
			body: {
				content: {
					"application/json": {
						schema: z.object({
							watchTime: z.number().optional().describe("How long the user watched the video in seconds"),
							quality: z.string().optional().describe("Video quality setting (e.g., '720p', '1080p')"),
							referrer: z.string().optional().describe("Where the user came from (e.g., 'search', 'channel', 'recommendation')"),
							deviceType: z.enum(["desktop", "mobile", "tablet", "tv"]).optional().describe("Type of device used"),
							source: z.enum(["watch", "embed"]).optional().describe("Playback surface: the watch page (default) or the embed player on another site"),
							trafficSource: z.enum(TRAFFIC_SOURCES).optional().describe("Where the view came from (docs/specs/CREATOR-STUDIO.md §8.4)"),
							autoplay: z.boolean().optional().describe("The player started this video on its own (an up-next or playlist advance), not the viewer: counted separately so creator analytics stay honest"),
							referrerHost: z.string().max(253).optional().describe("External only: the host of the referring site"),
							embedOrigin: z.string().max(300).optional().describe("Embed only: origin of the page that embeds the player (never a path)"),
							uiLanguage: z.enum(UI_LANGUAGES).optional().describe("The language the app or site is shown in (default: X-App-Locale)"),
							viewer: z.object({
								device: z.enum(DEVICE_CLASSES).optional(),
								country: z.string().regex(/^[A-Z]{2}$/).optional(),
								campaign: z.string().max(40).optional(),
							}).optional().describe("Sent by the website's server, whose own request says nothing about the browser it served: device class, country and utm_source of that browser. Read only with the service key; ignored from anyone else and from native apps"),
							location: z.object({
								country: z.string().optional(),
								region: z.string().optional(),
								city: z.string().optional(),
							}).optional().describe("User location data (if available)"),
						}),
					},
				},
			},
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "View tracked successfully",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								viewCount: z.number(),
								message: z.string(),
							}),
						}),
					},
				},
			},
			"404": {
				description: "Video not found",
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
			"503": {
				description: "The view could not be counted (counter and fallback both unavailable)",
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

		const { id } = request.params;
		// Get auth context for user information
		const userId = this.getUserId(c);
		const { channelId } = request.headers;
		const viewData = request.body;

		// Get video from storage
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof BusinessVideo>;
		const repository = new R2Repository<VideoType>(bucket);
		const video = await repository.getObject(id);

		// Deleted and moderation-hidden videos never count a view (embeds of removed videos included)
		if (!video || isVideoRemoved(video)) {
			return c.json({
				success: false,
				error: "Video not found",
			}, 404);
		}

		// Check privacy permissions
		if (await isClosedTo(c.env, video, userId)) {
			return c.json({
				success: false,
				error: "Video not found", // Don't reveal that private video exists
			}, 404);
		}

		// Count the view through the per-video counter: it is the single writer of
		// `views`, so concurrent views are never lost and this request never
		// writes the video JSON (a blind write here used to revert concurrent
		// edits, likes and comments). See lib/view-counter.ts.
		let viewCount: number;
		try {
			const counted = await countView(c.env, id);
			if (counted.via === 'counter') {
				// Stored count plus this shard's views that are not flushed yet;
				// viewers get the exact count pushed when the shard flushes.
				viewCount = (video.views || 0) + counted.unflushed;
			} else {
				viewCount = counted.views;
				broadcastInBackground(c, `video:${id}`, 'view_count_updated', { videoId: id, viewCount });
			}
		} catch (error) {
			logger.error('[views] view not counted', { videoId: id, error: String(error) });
			return c.json({ success: false, error: "View not counted, try again" }, 503);
		}

		// Send detailed analytics event
		// May this view count toward Trending / Popular (wiki E07 "Discovery ranking")? Never the owner,
		// staff, test accounts, crawlers or autoplay; the processor counts a viewer once per video per day.
		const origin = viewOrigin(c.req.raw, viewData.source === "embed", c.env);
		const auth = this.getAuth(c);
		const excluded = rankExclusion({
			userId,
			roles: auth?.payload?.roles,
			email: auth?.email ?? auth?.payload?.email,
			videoOwnerId: video.userId,
			autoplay: viewData.autoplay === true,
			device: origin.originDevice,
		});
		let rankViewer: string | null = null;
		if (!excluded) {
			try {
				rankViewer = await viewerKey(c.env.SEARCH_DB as never, c.req.raw, userId);
			} catch (error) {
				// The view still counts everywhere else; only its ranking signal is lost
				logger.warn('[views] ranking viewer key unavailable', { videoId: id, error: String(error) });
			}
		}

		const uiLanguage = viewData.uiLanguage ?? uiLanguageOf(c.req.header('X-App-Locale'));
		const queue = new Queue(c.env.queue);
		await queue.send(MessageType.VideoView, {
			videoId: id,
			videoTitle: video.title,
			videoOwnerId: video.userId,
			// null for legacy videos without a channel
			videoChannelId: video.channelId ?? null,
			trackedView: true,
			viewerId: userId,
			viewerChannelId: channelId,
			watchTime: viewData.watchTime,
			quality: viewData.quality,
			referrer: viewData.referrer,
			// docs/embeds §6: the processor rolls these into per-day source / embed-origin counts
			source: viewData.source === "embed" ? "embed" : "watch",
			embedOrigin: viewData.source === "embed" ? normalizeEmbedOrigin(viewData.embedOrigin) : null,
			trafficSource: viewData.trafficSource ?? "unknown",
			// docs/specs/PLAYLIST-PLAYBACK.md: autoplayed views are rolled up apart from chosen ones
			autoplay: viewData.autoplay === true,
			...(viewData.trafficSource === "external" && normalizeReferrerHost(viewData.referrerHost)
				? { referrerHost: normalizeReferrerHost(viewData.referrerHost) as string }
				: {}),
			deviceType: viewData.deviceType,
			location: viewData.location,
			// Request origin (request-origin.ts): bounded dimensions only, no UA, IP or URL
			...origin,
			...(viewData.viewer && (await fromOurWebsite(c)) ? forwardedOrigin(c.req.raw, viewData.viewer, viewData.source === "embed") : {}),
			...(uiLanguage ? { originLanguage: uiLanguage } : {}),
			...(rankViewer ? { rankViewer } : {}),
			timestamp: new Date().toISOString(),
			sessionId: crypto.randomUUID(), // Generate unique session ID for this view
		});

		return {
			success: true,
			result: {
				viewCount,
				message: "View tracked successfully",
			},
		};
	}
}

/** The caller is the website's server: it shows the service-to-service key, as for /internal/*. */
async function fromOurWebsite(c: AppContext): Promise<boolean> {
	const binding = (c.env as unknown as { INTERNAL_API_KEY?: string | { get(): Promise<string> } }).INTERNAL_API_KEY;
	return constantTimeEqual(c.req.header("X-API-Key"), typeof binding === "string" ? binding : await binding?.get());
}

/**
 * The origin of a view the website's server forwarded for a browser (web app/api/analytics/video):
 * the forwarded facts replace those of the server's own request. Ranking keeps using the request.
 */
function forwardedOrigin(
	request: Request,
	viewer: { device?: string; country?: string; campaign?: string },
	embed: boolean,
): { originSurface?: string; originDevice?: string; originCountry?: string; originCampaign?: string } {
	if (request.headers.get(CLIENT_HEADER)) return {};
	const campaign = campaignOf(viewer.campaign);
	return {
		originSurface: embed ? "embed" : "web",
		originDevice: viewer.device ?? "unknown",
		// Set even when absent: the server's own country is not the viewer's
		originCountry: viewer.country,
		...(campaign ? { originCampaign: campaign } : {}),
	};
}

/** The view's origin dimensions: surface, device, country, and the watch page's utm_source. */
export function viewOrigin(request: Request, embed: boolean, env: object): { originSurface: string; originDevice: string; originCountry?: string; originCampaign?: string } {
	const origin = originOf(request, { app: "api", embed, ours: ownHostsOfEnv(env) });
	let campaign: string | undefined;
	try {
		const page = request.headers.get("referer");
		campaign = page ? campaignOf(new URL(page).searchParams.get("utm_source")) : undefined;
	} catch {
		campaign = undefined;
	}
	return {
		originSurface: origin.surface,
		originDevice: origin.device,
		...(origin.country ? { originCountry: origin.country } : {}),
		...(campaign ? { originCampaign: campaign } : {}),
	};
}
