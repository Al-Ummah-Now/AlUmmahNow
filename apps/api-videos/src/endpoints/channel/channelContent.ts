import { hasClosedCaptionTitleReview, type CaptionTitleReviewState } from '../../lib/translate/bulk-caption-titles';
import { readCaptionTitleReviewPair } from '../../lib/translate/title-suggestion';
import type { MediaVideo } from '../../lib/media/r2-delivery';
import { studioProcessingFailures } from '../../lib/media/studio-reprocess';
import { loadChannelRecord } from '../../lib/channelAccess';
import { Num, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { ATTENTION_BITS, attentionReasons, videoAttentionBits, videoProcessingSince, can, channelRoleOf, hasOnlyPlaceholderTitles, NEEDS_ATTENTION_STATUS, isUploadIssueCode, readReviewQueueMinutes, STUDIO_VIDEO_STATUSES, studioFailureKind, studioTranscodeState, studioVideoStatus, type StudioVideoStatus } from "@al-ummah/shared-types";
import { AuthenticatedRoute, AppContext } from "../../base";
import { Channel as BusinessChannel, ResponseError, Video as BusinessVideo } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import { logger } from "../../lib/logger";
import { studioFileName, transformVideoToView } from "../../lib/transformations";
import { premiereTimes } from "../../lib/live/premieres";
import { ALL_CONTENT_STATUS, type ChannelContentView, channelContentAttention, channelContentCounts, channelDuplicateGroups, channelContentIds, healChannelContentRows, UPLOADED_WITHIN_DAYS, scheduleOwnershipHeal, waitUntilOf } from "../../lib/search/ownership";

const MAX_PAGE = 100;

const errors = {
	"401": { description: "Sign in required", content: { "application/json": { schema: ResponseError } } },
	"403": { description: "No access to this channel", content: { "application/json": { schema: ResponseError } } },
	"404": { description: "Channel not found", content: { "application/json": { schema: ResponseError } } },
	"503": { description: "The index cannot be read right now; try again shortly (an incomplete index is served with indexComplete: false)", content: { "application/json": { schema: ResponseError } } },
};

/**
 * Checks the caller may see this channel's private content. Until channel roles
 * ship (PR #462) only the owner can; a site role never grants it.
 */
export async function requireContentAccess(c: AppContext, channelId: string, userId: string): Promise<Response | null> {
	type ChannelType = z.infer<typeof BusinessChannel>;
	const channel = await new R2Repository<ChannelType>(c.env.channels).getObject(channelId);
	if (!channel || channel.isDeleted) return c.json({ success: false, error: "Channel not found" }, 404);
	// The owner or a channel member who may see private videos (shared channel roles); a site role never grants it
	if (!can(channelRoleOf(channel, userId), "video.view_private")) return c.json({ success: false, error: "Forbidden" }, 403);
	return null;
}

export function healRows(c: AppContext, channelId: string): Promise<boolean> {
	type VideoType = z.infer<typeof BusinessVideo>;
	const repository = new R2Repository<VideoType>(c.env.videos);
	return healChannelContentRows(c.env as never, channelId, (id) => repository.getObject(id));
}

/**
 * Server-Timing for the Studio lists (seen in the browser's Network panel; Timing-Allow-Origin
 * lets the page read it). Workers' clock moves across I/O, so each span is that I/O's wait.
 */
export function serverTimer() {
	const spans: string[] = [];
	let last = Date.now();
	return {
		mark(name: string, desc?: string) {
			const now = Date.now();
			spans.push(`${name};dur=${now - last}${desc ? `;desc="${desc}"` : ""}`);
			last = now;
		},
		apply(c: AppContext) {
			c.header("Server-Timing", spans.join(", "));
			c.header("Timing-Allow-Origin", "*");
		},
	};
}

/**
 * The index answered but is not complete (rows marked for re-sync, a rebuild
 * in progress, rows not yet given their Studio columns): the list is served
 * as it is, flagged indexComplete: false, and the heal is advanced after the
 * response. Before #859 these answered 503 index_rebuilding for every channel
 * until a full pass finished, which under steady writes it never did.
 */
export function healLater(c: AppContext): void {
	scheduleOwnershipHeal(c.env as never, waitUntilOf(c as never), "video");
}

/** D1 could not be read at all: the one case still answered with 503. */
export function rebuilding(c: AppContext): Response {
	scheduleOwnershipHeal(c.env as never, waitUntilOf(c as never), "video");
	return c.json({ success: false, error: "index_rebuilding" }, 503);
}

/** GET /api/channels/:id/content: one page of a channel's videos in one status. */
export class ChannelContentList extends AuthenticatedRoute {
	schema = {
		tags: ["Channels"],
		summary: "List a channel's videos for Studio",
		request: {
			params: z.object({ id: Str({ description: "Channel id" }) }),
			query: z.object({
				// all (every video that is not deleted), a video status, or needs_attention: every video with a
				// problem the creator can act on (studio-attention.ts). Omitted is published, as older clients expect.
				status: z.enum([ALL_CONTENT_STATUS, ...STUDIO_VIDEO_STATUSES, NEEDS_ATTENTION_STATUS] as unknown as [ChannelContentView, ...ChannelContentView[]]).optional().default("published"),
				uploaded: z.enum(["all", ...Object.keys(UPLOADED_WITHIN_DAYS)] as ["all", ...(keyof typeof UPLOADED_WITHIN_DAYS)[]]).optional().default("all"),
				q: z.string().trim().max(200).optional(),
				visibility: z.enum(["all", "public", "private"]).optional().default("all"),
				type: z.enum(["all", "videos", "shorts"]).optional().default("all"),
				duration: z.enum(["all", "short", "medium", "long"]).optional().default("all"),
				category: z.string().max(64).optional(),
				language: z.string().max(16).optional(),
				sort: z.enum(["newest", "oldest", "views", "title"]).optional().default("newest"),
				limit: Num({ required: false, default: 30 }),
				cursor: z.string().regex(/^\d+$/).optional(),
				hasTitleSuggestion: z.literal('true').optional(),
				// Only videos with an open duplicate group in the channel (the DUP tables, kept on attention_ext)
				duplicates: z.literal('true').optional(),
			}),
		},
		responses: {
			"200": {
				description: "Videos and the cursor of the next page",
				content: { "application/json": { schema: z.object({ success: z.boolean(), result: z.object({ items: z.array(z.record(z.string(), z.unknown())), cursor: z.string().nullable() }) }) } },
			},
			...errors,
		},
	};

	async handle(c: AppContext) {
		const { params, query } = await this.getValidatedData<typeof this.schema>();
		const timer = serverTimer();
		const denied = await requireContentAccess(c, params.id, this.getUserId(c) as string);
		timer.mark("access", "channel record (R2)");
		if (denied) return denied;

		const rowsReady = await healRows(c, params.id);
		timer.mark("heal", "rows missing Studio columns (D1)");

		const limit = Math.min(Math.max(1, query.limit ?? 30), MAX_PAGE);
		const offset = Number(query.cursor ?? 0);
		// One extra row tells whether there's a next page
		const read = await channelContentIds(c.env as never, { ...query, duplicates: query.duplicates === 'true', status: query.status ?? "published", channelId: params.id, limit: limit + 1, offset });
		timer.mark("index", "page of ids (D1)");
		if (!read) return rebuilding(c);
		const ids = read.value;
		const indexComplete = rowsReady && read.complete;
		if (!indexComplete) healLater(c);

		type VideoType = z.infer<typeof BusinessVideo> & Pick<MediaVideo, 'r2'>;
		const repository = new R2Repository<VideoType>(c.env.videos);
		const page = ids.slice(0, limit);
		const loaded = await Promise.all(page.map((id) => repository.getObject(id)));
		timer.mark("r2", `${page.length} video records, in parallel`);
		const videos = loaded.filter((video): video is VideoType => !!video && !video.isDeleted && video.channelId === params.id);
		const now = Date.now();
		const [premieres, failures, attention] = await Promise.all([
			premiereTimes(c.env as never, loaded),
			studioProcessingFailures(c.env, videos).catch((error) => {
				logger.warn("[ChannelContent] Could not read processing failures", { channelId: params.id, error: String(error) });
				return new Map();
			}),
			// Every list shows a row's reasons (the attention view lists only rows that have one)
			channelContentAttention(c.env as never, videos.map((video) => video.id)).catch((error) => {
				logger.warn("[ChannelContent] Could not read attention flags", { channelId: params.id, error: String(error) });
				return new Map();
			}),
		]);
		// The group each duplicate row belongs to, so the row opens its compare view
		const duplicateIds = videos.filter((video) => ((attention.get(video.id)?.attentionExt ?? 0) & ATTENTION_BITS.duplicate) !== 0).map((video) => video.id);
		const duplicateGroups = duplicateIds.length === 0 ? new Map<string, string>() : await channelDuplicateGroups(c.env as never, params.id, duplicateIds).catch((error) => {
			logger.warn("[ChannelContent] Could not read duplicate groups", { channelId: params.id, error: String(error) });
			return new Map<string, string>();
		});
		const items = videos.map((video) => {
			const status = studioVideoStatus(video);
			const premiere = premieres.get(video.id);
			return {
				...transformVideoToView(video),
				...studioFileName(video),
				isDraft: video.isDraft === true,
				uploadStatus: video.uploadStatus,
				studioStatus: status,
				studioTranscode: status === 'processing' ? studioTranscodeState(video) : undefined,
				failureKind: status === 'failed' ? studioFailureKind(video) : null,
				processingFailure: failures.get(video.id),
				...(video.processingIssue && status !== 'processing' ? { processingIssue: {
					kind: video.processingIssue.kind,
					...(isUploadIssueCode(video.processingIssue.code) ? { code: video.processingIssue.code } : {}),
				} } : {}),
				...(premiere ? { premiere } : {}),
				// The object's own problems from the record just read (the index row may lag a write);
				// failed captions and open duplicates from the index (other tables keep them)
				...(duplicateGroups.has(video.id) ? { duplicateGroupId: duplicateGroups.get(video.id) } : {}),
				attention: attentionReasons({ attention: videoAttentionBits(video as never), attentionExt: attention.get(video.id)?.attentionExt ?? 0, processingSince: videoProcessingSince(video as never) }, now),
			};
		});

		const closedReviews = new Set(loaded.filter((video) => video && hasClosedCaptionTitleReview(video as CaptionTitleReviewState)).map((video) => video!.id));
		const candidates = items.filter((item) => item.studioStatus !== 'processing' && !closedReviews.has(item.id));
		const ready = new Set<string>();
		const subtitles = c.env.subtitles;
		if (subtitles && candidates.length > 0) {
			const channelRecord = await loadChannelRecord(c.env as never, params.id);
			const owner = async () => channelRecord?.userId ?? null;
			const mayEdit = can(channelRoleOf(channelRecord, this.getUserId(c)), 'video.edit');
			// Bound the extra storage reads to the current Studio page and keep failures local to the badge.
			for (let at = 0; mayEdit && at < candidates.length; at += 5) {
				await Promise.all(candidates.slice(at, at + 5).map(async (item) => {
					const suggestion = await readCaptionTitleReviewPair(subtitles, item.id, hasOnlyPlaceholderTitles(item.title, item.titleLocalized) ? owner : async () => null).catch(() => null);
					if (suggestion) {
						Object.assign(item, { captionTitleReady: true });
						ready.add(item.id);
					}
				}));
			}
		}

		// Held videos show the live queue time (VR6); read once per list, only when one is held
		const held = items.some((item) => item.studioStatus === "in_review" && (item as { review?: { status?: string } }).review?.status !== "checking");
		const reviewQueueMinutes = held ? await readReviewQueueMinutes(c.env.global_settings as never) : null;

		logger.info("[ChannelContent] Listed", { channelId: params.id, status: query.status, count: items.length });
		timer.apply(c);
		return c.json({ success: true, result: { items: query.hasTitleSuggestion ? items.filter((item) => ready.has(item.id)) : items, cursor: ids.length > limit ? String(offset + limit) : null, indexComplete, reviewQueueMinutes } });
	}
}

/** GET /api/channels/:id/content/summary: how many videos are in each status. */
export class ChannelContentSummary extends AuthenticatedRoute {
	schema = {
		tags: ["Channels"],
		summary: "Count a channel's videos per Studio status",
		request: { params: z.object({ id: Str({ description: "Channel id" }) }) },
		responses: {
			"200": {
				description: "Videos per status, all (every video that is not deleted), needs_attention (any status) and duplicates (videos with an open duplicate group, any status)",
				content: { "application/json": { schema: z.object({ success: z.boolean(), result: z.object({ counts: z.record(z.string(), z.number()) }) }) } },
			},
			...errors,
		},
	};

	async handle(c: AppContext) {
		const { params } = await this.getValidatedData<typeof this.schema>();
		const timer = serverTimer();
		const denied = await requireContentAccess(c, params.id, this.getUserId(c) as string);
		timer.mark("access", "channel record (R2)");
		if (denied) return denied;
		const rowsReady = await healRows(c, params.id);
		timer.mark("heal", "rows missing Studio columns (D1)");
		const read = await channelContentCounts(c.env as never, params.id);
		timer.mark("index", "counts per status (D1)");
		if (!read) return rebuilding(c);
		const indexComplete = rowsReady && read.complete;
		if (!indexComplete) healLater(c);
		timer.apply(c);
		return c.json({ success: true, result: { counts: read.value, indexComplete } });
	}
}
