import { privateAnswer } from '../../lib/private-answer';
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { MEDIA_PROVIDER_IDS, PLAYBACK_FALLBACK_REASONS, blurPlay, mayShowClear, type BlurView, type PlaybackSourceView } from "@al-ummah/shared-types";
import { OptionalAuthRoute, AppContext } from "../../base";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import { transformVideoToView } from "../../lib/transformations";
import R2Repository from "../../lib/r2Repo";
import { apiError } from "../../lib/api-error";
import { answerMayNameClear, clearOf } from "../../middleware/blur-guard";
import { logger } from "../../lib/logger";
import { applyPlayback, choosePlayback, countFallback, logDecision, parseExclude, parseFallbackReason } from "../../lib/media/playback";
import { countProviderFailure, reporterKey, reporterNetwork } from "../../lib/media/health";
import { getSecret } from "../../lib/env-helpers";
import { videoReadAccess } from '../../lib/videoReadAccess';
import { playbackReporter, recordPlaybackFailure } from '../../lib/media/playback-failures';

const PLAYBACK_RESPONSES = {
	"200": {
		description: "The URL to play",
		content: {
			"application/json": {
				schema: z.object({
					id: z.string(),
					playUrl: z.string().optional(),
					thumbnailUrl: z.string().optional(),
					delivery: z.object({ source: z.enum(MEDIA_PROVIDER_IDS) }),
					sources: z.array(z.object({ provider: z.enum(MEDIA_PROVIDER_IDS), src: z.string(), type: z.literal("application/x-mpegURL") })).describe("Remaining sources in the order to try"),
					blur: z.object({ state: z.enum(["women", "all"]) }).optional().describe("What is blurred in these sources, as on GET /api/videos/:id. Missing: nothing"),
				}),
			},
		},
	},
	"404": { description: "Video not found", content: { "application/json": { schema: ResponseError } } },
};

/**
 * GET /api/videos/:id/playback?exclude=<provider>[,<provider>…]&reason=<code>
 *
 * For players that keep one URL (older native builds): when the source they were given fails, the
 * API decides again without the failed providers (docs/media-delivery/PROVIDERS.md), logs it with
 * the player's reason, counts it against the provider that failed (the last one listed; provider
 * health) and returns the next source plus the remaining list. Players that got `sources` walk that
 * list themselves and only report here. Same visibility rules as GET /api/videos/:id.
 */
export class VideoPlayback extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "Playback sources without the failed ones",
		description:
			"🔓 **Authentication Optional**: What to play when a source failed in the player. " +
			"`exclude` lists the providers that failed (comma separated, the latest last); `reason` (the player's error class) is logged and counted.",
		request: {
			params: z.object({ id: Str({ description: "Video id" }) }),
			query: z.object({
				exclude: z.string().max(64).describe(`Providers that failed, comma separated, the latest last (${MEDIA_PROVIDER_IDS.join(", ")})`),
				reason: z.string().max(32).optional().describe(`Why: ${PLAYBACK_FALLBACK_REASONS.join(", ")} (anything else counts as other)`),
				status: z.coerce.number().int().min(100).max(599).optional().describe("HTTP status of the failed manifest request, when the player could read it"),
			}),
		},
		responses: PLAYBACK_RESPONSES,
	};

	async handle(c: AppContext) {
		const request = await this.getValidatedData<typeof this.schema>();
		return playbackFallback(c, this.getUserId(c), { id: request.params.id, exclude: request.query.exclude, reason: request.query.reason, status: request.query.status });
	}
}

/**
 * POST /api/videos/:id/playback: the same answer, with the failed request and the CDN's response
 * (owner 2026-12-20: "always record the request and response"). The web sends it from its Server
 * Action with the browser's user agent in X-AUN-Viewer-UA (lib/media/playback-failures.ts).
 */
export class VideoPlaybackReport extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "Report a failed source, with its request and response, and get what to play next",
		description:
			"🔓 **Authentication Optional**: as GET /api/videos/{id}/playback, with the failed manifest request and the CDN's answer in the body. " +
			"Signatures, cookies and client addresses are never stored.",
		request: {
			params: z.object({ id: Str({ description: "Video id" }) }),
			body: {
				content: {
					"application/json": {
						schema: z.object({
							exclude: z.string().max(64),
							reason: z.string().max(32).optional(),
							status: z.number().int().min(100).max(599).nullable().optional(),
							capture: z
								.object({
									at: z.string().max(40).optional(),
									request: z.record(z.string(), z.unknown()).optional(),
									response: z.record(z.string(), z.unknown()).optional(),
								})
								.optional(),
						}),
					},
				},
			},
		},
		responses: PLAYBACK_RESPONSES,
	};

	async handle(c: AppContext) {
		const request = await this.getValidatedData<typeof this.schema>();
		const body = request.body;
		// The whole capture is at most a few KB; anything bigger is dropped, the report still counts
		const capture = body.capture && JSON.stringify(body.capture).length <= 16_384 ? body.capture : undefined;
		return playbackFallback(c, this.getUserId(c), { id: request.params.id, exclude: body.exclude, reason: body.reason, status: body.status ?? undefined, capture });
	}
}

/**
 * POST /api/videos/:id/clear-playback: the viewer used the switch on a video whose women are blurred
 * (docs/features/blur-women.md). The one place that gives out the clear version's address. It is asked
 * for one video at a time and nothing is kept about it: the next time the video starts blurred again.
 * POST, so that no crawler, link preview or prefetch gets there. A video that has no such switch (not
 * checked yet, or no woman in it) answers with what plays anyway.
 */
export class VideoClearPlayback extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "Play a video without the blur, after the viewer used the switch on it",
		description:
			"🔓 **Authentication Optional**: call it only when the viewer turns the blur off on this video (`blur.state` is `women`), never ahead of time. " +
			"Do not keep the answer: a replay starts blurred.",
		request: { params: z.object({ id: Str({ description: "Video id" }) }) },
		responses: PLAYBACK_RESPONSES,
	};

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const video = await new R2Repository<z.infer<typeof BusinessVideo>>(c.env.videos).getObject(params.id);
		if (!(await videoReadAccess(c.env, video, this.getUserId(c)))) return apiError(c, 404, "not_found");
		const choice = await choosePlayback(c.env as never, video as never, { context: "clear", ...(mayShowClear(blurPlay(video as never)) ? { clear: true as const } : {}) });
		logDecision(choice.decision);
		privateAnswer(c);
		answerMayNameClear(c, clearOf(video as never));
		const { playUrl, sources, blur } = applyPlayback<{ playUrl?: string; sources?: PlaybackSourceView[]; blur?: BlurView }>({}, choice, video as never);
		return { id: params.id, ...(playUrl ? { playUrl } : {}), delivery: { source: choice.source }, sources: sources ?? [], ...(blur ? { blur } : {}) };
	}
}

async function playbackFallback(c: AppContext, userId: string | undefined | null, input: { id: string; exclude: string; reason?: string; status?: number; capture?: unknown }) {
		const { id } = input;
		const reason = parseFallbackReason(input.reason);
		const request = { query: { exclude: input.exclude } };

		const notFound = () => c.json({ success: false, error: "Object not found" }, 404);
		const repository = new R2Repository<z.infer<typeof BusinessVideo>>(c.env.videos);
		const video = await repository.getObject(id);
		// The video GET's rule (lib/videoReadAccess.ts): removed → no one; not open to anyone
		// (private, draft, scheduled, still processing) → owner and allowed members only (#1241)
		if (!(await videoReadAccess(c.env, video, userId))) return notFound();

		const exclude = parseExclude(request.query.exclude);
		if (!exclude.length) return c.json({ success: false, error: "exclude must name a provider" }, 400);
		const failed = exclude[exclude.length - 1]!;
		const choice = await choosePlayback(c.env as never, video as never, { exclude, reason, context: "fallback" });
		logDecision(choice.decision);
		// The answer is never refused (a player is waiting on it); only the count (D1 writes) is rate
		// limited, per video and per client network (6 a minute each), so a client looping over videos
		// or a burst on one video cannot turn into a write per request
		let count = true;
		if (c.env.WATCH_TIME_LIMITER) {
			try {
				const network = reporterNetwork(c.req.header("CF-Connecting-IP"));
				count = (await c.env.WATCH_TIME_LIMITER.limit({ key: `playback-fallback:${id}` })).success;
				if (count && network) count = (await c.env.WATCH_TIME_LIMITER.limit({ key: `playback-fallback-net:${network}` })).success;
			} catch (error) {
				logger.warn("[playback] rate limiter unavailable", { error });
			}
		}
		// A health signal only when the provider really was offered for this video
		const plausible = choice.decision.ready.includes(failed);
		// Every report of a source that was really offered is kept with who sent it and, when the
		// player had it, the request and the CDN's answer; only real viewers flag the admin
		if (count && plausible) {
			const record = recordPlaybackFailure(c.env as never, {
				videoId: id,
				provider: failed,
				reason,
				status: input.status ?? null,
				capture: input.capture,
				reporter: playbackReporter(c.req.raw.headers, !!userId, (c.req.raw as { cf?: Record<string, unknown> }).cf as never),
			});
			try {
				c.executionCtx.waitUntil(record);
			} catch {
				await record;
			}
		}
		if (count) {
			const write = Promise.all([
				countFallback(c.env as never, { day: new Date().toISOString().slice(0, 10), requested: failed, actual: choice.source, reason, column: "server_fallbacks" }),
				plausible
					? getSecret(c.env.MEDIA_SIGN_KEY, "MEDIA_SIGN_KEY")
							.then((key) => reporterKey(c.req.header("CF-Connecting-IP"), key))
							.then((reporter) => (reporter ? countProviderFailure(c.env as never, failed, reporter) : undefined))
							.catch((error) => logger.warn("[playback] Could not count a provider failure", { error: error instanceof Error ? error.message : String(error) }))
					: undefined,
			]);
			try {
				c.executionCtx.waitUntil(write);
			} catch {
				await write;
			}
		}

		const view = applyPlayback(transformVideoToView(video), choice, video as never);
		privateAnswer(c);
		// Nothing left to try: no playUrl (the player shows its error)
		const blur = choice.blur ? { blur: choice.blur } : {};
		if (!choice.sources.length) return { id: view.id, delivery: { source: choice.source }, sources: [], ...blur };
		return { id: view.id, playUrl: view.playUrl, thumbnailUrl: view.thumbnailUrl, delivery: { source: choice.source }, sources: view.sources, ...blur };
}
