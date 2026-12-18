import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { PublicRoute, AppContext } from "../../base";
import { ResponseError } from "../../lib/types";
import { logger } from "../../lib/logger";
import { apiError } from "../../lib/api-error";
import { loadXStream, queueXStreamRemux, xStreamCacheControl, X_STREAM_MAX_AGE } from "../../lib/media/x-stream";
import type { PublicPlayEnv } from "../../lib/media/public-play";

/**
 * GET /api/v1/videos/:id/x-stream — the progressive MP4 of a public video, by redirect
 * (lib/media/x-stream.ts). The web app's stable `/media/v/<id>.mp4`, X's `twitter:player:stream`,
 * forwards this redirect.
 */
export class VideoXStream extends PublicRoute {
	schema = {
		tags: ["Videos"],
		summary: "Progressive MP4 of a public video (redirect)",
		description:
			"🌐 **Public**: 302 to a progressive MP4 of one public, published video: the public R2 MP4 (stable), or " +
			"Bunny's MP4 fallback, freshly signed (cached 5 minutes). 404 for anything not public and published, and " +
			"for a video whose MP4 is still being made (the job is queued; try again later).",
		request: {
			params: z.object({ id: Str({ description: "Video id" }) }),
		},
		responses: {
			"302": { description: "Location: the MP4" },
			"404": { description: "Not a public, published video, or its MP4 is not made yet", content: { "application/json": { schema: ResponseError } } },
		},
	};

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const env = c.env as unknown as PublicPlayEnv;
		const found = await loadXStream(env, params.id);
		if (!found) return apiError(c, 404, "not_found", undefined, { "Cache-Control": `public, max-age=${X_STREAM_MAX_AGE.none}` });
		const { target, video } = found;
		if (target.kind !== "r2" && target.remux) {
			const queued = queueXStreamRemux(env, video).catch((error) =>
				logger.warn("[XStream] Remux not queued", { videoId: video.id, error: error instanceof Error ? error.message : String(error) }),
			);
			try {
				c.executionCtx.waitUntil(queued);
			} catch {
				await queued;
			}
		}
		if (target.kind === "none") {
			return apiError(c, 404, "not_found", undefined, { "Cache-Control": xStreamCacheControl(target) });
		}
		return new Response(null, { status: 302, headers: { Location: target.url, "Cache-Control": xStreamCacheControl(target) } });
	}
}
