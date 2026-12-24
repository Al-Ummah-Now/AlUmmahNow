import { askKidsCheckAgain, getKidsCheck, isMadeForKids, type KidsCheckRow, type SearchDb, type VideoObject } from "@al-ummah/shared-types";
import { z } from "zod";
import { AuthenticatedRoute, AppContext } from "../../base";
import { apiError } from "../../lib/api-error";
import { canOnVideo } from "../../lib/channelAccess";
import { creatorKidsCheck } from "../../lib/kidsChecks";
import { logger } from "../../lib/logger";
import R2Repository from "../../lib/r2Repo";

const Localized = z.object({ en: z.string(), ar: z.string() });
const KidsCheckSchema = z.object({
	state: z.enum(["none", "checking", "with_person", "shown", "not_shown"]).describe("none: not for kids, or not public yet; checking: no answer yet; with_person: a person will look at it before the kids category shows it; shown: found suitable for young children; not_shown: kept out of the kids category (still public everywhere else)"),
	kidsCategory: z.boolean().describe("The video's category is for kids; false: only its made-for-kids mark is why it is checked"),
	reasons: z.array(z.object({
		code: z.string(),
		text: Localized,
		quote: z.string().optional().describe("The words it is about, as the video has them"),
		at: z.number().optional().describe("Seconds into the video"),
	})),
	canAskAgain: z.boolean().describe("POST …/kids-check/ask is open: once for each version of the video"),
	asked: z.boolean().describe("Another look was asked for and a person has not answered yet"),
});
const Envelope = z.object({ success: z.boolean(), result: KidsCheckSchema });
const Problem = z.object({ success: z.boolean(), error: z.string(), code: z.string().optional() });
const params = z.object({ id: z.string().min(1).max(100) });

type Found = { db: SearchDb; video: VideoObject; row: KidsCheckRow | null };

/** The video of someone who may edit it, with its check. Anyone else gets the same 404 as for no video. */
async function find(c: AppContext, id: string, userId: string): Promise<Found | Response> {
	const db = (c.env as { SEARCH_DB?: SearchDb }).SEARCH_DB;
	if (!db) return apiError(c, 503, "service_unavailable");
	const video = await new R2Repository<VideoObject>(c.env.videos).getObject(id);
	if (!video || (video as { isDeleted?: boolean }).isDeleted || !(await canOnVideo(c.env as never, video as never, userId, "video.edit"))) {
		return apiError(c, 404, "not_found");
	}
	return { db, video, row: isMadeForKids(video) ? await getKidsCheck(db, id) : null };
}

/** GET /api/videos/:id/kids-check */
export class KidsCheckGet extends AuthenticatedRoute {
	schema = {
		tags: ["Videos"],
		summary: "Whether your video is shown as for kids",
		description: "🔒 Authenticated; people who may edit the video. A public video in a kids category, or marked made for kids, is checked for young children before places for kids show it. It stays public everywhere else meanwhile.",
		request: { params },
		responses: {
			"200": { description: "Its state", content: { "application/json": { schema: Envelope } } },
			"404": { description: "No such video, or not yours", content: { "application/json": { schema: Problem } } },
		},
	};

	async handle(c: AppContext) {
		const { params: { id } } = await this.getValidatedData<typeof this.schema>();
		const found = await find(c, id, this.getUserId(c));
		if (found instanceof Response) return found;
		return c.json({ success: true, result: creatorKidsCheck(found.video, found.row) });
	}
}

/** POST /api/videos/:id/kids-check/ask: a person looks at it again. It decides nothing. */
export class KidsCheckAsk extends AuthenticatedRoute {
	schema = {
		tags: ["Videos"],
		summary: "Ask for another look at a video kept out of the kids category",
		description: "🔒 Authenticated; people who may edit the video. Only while it is `not_shown`, once for each version of the video.",
		request: { params },
		responses: {
			"200": { description: "Asked: a person will look at it", content: { "application/json": { schema: Envelope } } },
			"404": { description: "No such video, or not yours", content: { "application/json": { schema: Problem } } },
			"409": { description: "Nothing to ask about, or already asked", content: { "application/json": { schema: Problem } } },
		},
	};

	async handle(c: AppContext) {
		const { params: { id } } = await this.getValidatedData<typeof this.schema>();
		const found = await find(c, id, this.getUserId(c));
		if (found instanceof Response) return found;
		if (!creatorKidsCheck(found.video, found.row).canAskAgain || !(await askKidsCheckAgain(found.db, id))) {
			return apiError(c, 409, "kids_check_not_open");
		}
		logger.info("[KidsCheck] A creator asked for another look", { videoId: id });
		return c.json({ success: true, result: creatorKidsCheck(found.video, await getKidsCheck(found.db, id)) });
	}
}
