import { finishByOfOpened } from '../../lib/uploads/finish-by';
import { newTagsText } from '../../lib/tagInput';
import { MIN_TUS_CHUNK_BYTES } from '../../lib/media/r2-tus';
import { recordImageOwner } from '../../lib/csam/imageOwners';
import { apiError } from '../../lib/api-error';
import { uploadIdentity } from "../../lib/channelAccess";
import { categoryRefusal } from "../../lib/categories";
import { reportServerError, isTransientStorageError, CATEGORY_SLUG_PATTERN } from "@al-ummah/shared-types";
import { Str, Num } from "../../lib/chanfana-params";
import { createUploadRecord } from '../../lib/upload/uploadRecord';
import { checkThumbnailShape, imageSize, videoSizeOf } from '../../lib/thumbnail/shape';
import { z } from "zod";
import { channelContentCounts } from "../../lib/search/ownership";
import { checkDraftAllowed } from "../../lib/studioLimits";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import { Channel, VideoCategory } from "@al-ummah/shared-types";
import R2Repository from "../../lib/r2Repo";
import { fileReusedVideo, uploadCollection } from '../../lib/channelCollection';
import { BunnyStreamClient as stream } from "../../lib/bunny/stream";
import Queue, { MessageType } from "../../lib/queue";
import { requireSecret } from "../../lib/env-helpers";
import { fingerprintKey, initiateOnce, UploadClaimBusyError, UploadFingerprintSchema } from "../../lib/uploads/initiateOnce";
import { checkReusable, issueTusSession, reuseFields, type PlaceholderRecord } from "../../lib/uploads/placeholder";
import { patchVideo } from "../../lib/videoWrites";
import { markUploadCreated } from "../../lib/uploads/reaper";
import { thumbnailProcessor } from "../../lib/thumbnail";
import { adoptOrRequestSuggestion } from '../../lib/categorySuggestions';
import { logger } from '../../lib/logger';
import { scanInBackground, videoScanAbout, videoScanText } from '../../lib/moderation-scan';
import { AuthenticatedRoute, AppContext } from '../../base';
import { cleanTagList, VIDEO_VISIBILITIES } from '@al-ummah/shared-types';
import { uploadVisibility } from '../../lib/visibility';
import { planIngest, uploadsToBunny } from "../../lib/media/ingest";
import { cleanPicture } from "../../lib/media/clean-picture";
import { storeCustomThumbnail } from "../../lib/thumbnail/store";
import { bunnyRef } from "../../lib/media/providers";
import { prepareImportUpload, recordImportUpload, youtubeItemClaimKey, YtHttpError, type ImportUpload, type YtEnv } from "../../lib/youtube-import/service";
import { confirmYoutubeImportItem } from "../../middleware/upload-limits";
import { applySchedule, announceSchedule, scheduleDateProblem } from "../../lib/videoSchedule";
import { contentFlagFields } from "@al-ummah/shared-types";
import { flagOverlongImportTitle, videoTitleMap, videoTitleText } from "../../lib/videoTitle";
import { executionCtxOf } from "../../lib/channelComments";
import { contentFlagRefusal } from "../../lib/contentFlags";
import { aboutText, perLanguage } from '../../lib/textLimits';
import { sourceFileOf } from "../../lib/admin/channelVideos";

/** The initiate's JSON body (also the admin import's, wiki TOOLS-ADMIN TA-5, without youtubeImport). */
export const InitiateBodySchema = z.object({
	title: videoTitleText("Video title"),
	description: aboutText("Video description").optional(),
	fileSize: Num({ description: "File size in bytes", required: true }),
	durationSeconds: z.number().positive().optional().describe("Length the client measured, in seconds; checked against the tier's upload limits when sent"),
	mimeType: Str({ description: "MIME type of the video file", required: true }),
	isPublic: z.boolean().optional().default(true),
	visibility: z.enum(VIDEO_VISIBILITIES).optional().describe("public | unlisted | private (wins over isPublic; a draft is always private)"),
	isDraft: z.boolean().optional().describe("Save without publishing. A draft is always private"),
	tags: newTagsText().optional(),
	// The web uploader sends these; they were stripped by the schema, so the
	// Arabic title/description and the category chosen on upload were lost
	titleLocalized: videoTitleMap().optional().describe("Multi-language titles, e.g. {en, ar}"),
	descriptionLocalized: perLanguage(aboutText()).optional().describe("Multi-language descriptions, e.g. {en, ar}"),
	category: z.string().regex(CATEGORY_SLUG_PATTERN).optional().describe("Video category"),
	format: z.enum(['short', 'video', 'auto']).optional().describe("Upload as a Short or as a video; 'auto' (default) detects it from length and shape"),
	ageRestricted: z.boolean().optional().describe("Signed-in viewers of 18 or over only. Not available yet: 404 feature_off"),
	madeForKids: z.boolean().optional().describe("Made for kids: no comments, live chat, notifications or personalization (switch ageRules)"),
	categorySuggestionKey: z.string().min(8).max(80).regex(/^[A-Za-z0-9_-]+$/).optional()
		.describe("draftKey of the form's AI category suggestion (POST /api/videos/category-suggestions): the video adopts it and records whether the uploader kept it"),
	thumbnail: z.object({
		type: z.enum(['auto', 'custom']).describe("Thumbnail type: auto-generated or custom"),
		data: z.string().optional().describe("Base64 encoded image data for custom thumbnails"),
		position: z.number().min(0).max(100).optional().describe("Frame position (0-100%) for auto-generated thumbnails"),
		filename: z.string().optional().describe("Original filename"),
		video: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional()
			.describe("The video file's size as the browser reads it: an image of another shape is not stored (Bunny's frame is used instead)"),
	}).optional().describe("Thumbnail configuration"),
	youtubeImport: z.object({ importId: z.string().min(1).max(64), itemId: z.string().min(1).max(64) }).optional()
		.describe("Move from YouTube (wiki AUN-YT-IMPORT): the import item this file is. Title, description, tags, languages, visibility, schedule and publish date come from the item (the body's values for those are ignored); retrying the same item resumes its video"),
	fingerprint: UploadFingerprintSchema.optional().describe("File fingerprint (name, size, lastModified, SHA-256 of the first and last MiB). With it, retrying the same file reuses its unfinished video (same id, upload resumed at its offset) instead of creating a new one."),
});
export type InitiateBody = z.infer<typeof InitiateBodySchema>;

export class UploadInitiateEndpoint extends AuthenticatedRoute {
	schema = {
		tags: ["Videos"],
		summary: "Initiate Video Upload with TUS Support",
		description: "🔒 **Authentication Required**: Create a video record in Bunny.net Stream and get TUS configuration for resumable upload.",
		request: {
			body: {
				content: {
					"application/json": {
						schema: InitiateBodySchema,
					},
				},
			},
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Upload initiated successfully with TUS configuration",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								videoId: z.string().describe("Video GUID for upload"),
								tusSessionId: z.string().describe("Secure session ID for TUS proxy (client sends this to /api/videos/tus)"),
								chunkSize: z.number().describe("Recommended chunk size in bytes"),
								minChunkSize: z.number().describe("Smallest chunk worth sending on a slow or broken line, in bytes: a chunk that breaks is lost whole, so size it by the measured speed"),
								resumable: z.boolean().describe("Whether upload supports resume"),
								reused: z.boolean().optional().describe("True when an unfinished upload of the same file was reused (same videoId)"),
								tusUploadId: z.string().optional().describe("Proxy upload id of the reused video's earlier upload: resume at /api/videos/tus/<tusUploadId>"),
								tusUploadFileName: z.string().optional().describe("The file name that earlier upload (tusUploadId) was created with, when known. Without a hash to compare, resume it only with a file of this name and the same size"),
								tusUploadFileHash: z.string().optional().describe("SHA-256 (hex) of the first and last MiB of the earlier upload's file, when its client sent it (filehash upload metadata). Resume it only with a file of the same hash; the name may have changed"),
								expiresAt: z.string().optional().describe("ISO 8601 datetime when the TUS session expires"),
								finishBy: z.string().optional().describe("The last day to finish this upload (a date, YYYY-MM-DD); after it the upload is removed. Every byte moves it to 14 days later. Absent when nothing is removed: then name no day"),
								// Thumbnail fields
								thumbnailUrl: z.string().optional().describe("Primary thumbnail URL"),
								thumbnailSizes: z.object({
									hd: z.string().optional(),
									sd: z.string().optional(),
									mobile: z.string().optional(),
									thumb: z.string().optional(),
								}).optional().describe("Thumbnail URLs for different sizes"),
								// Legacy fields for backward compatibility
								libraryId: z.number().optional().describe("Library ID"),
								status: z.string().optional().describe("Upload status"),
								message: z.string().optional().describe("Status message"),
							}),
						}),
					},
				},
			},
			"401": {
				description: "Unauthorized - authentication required",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"404": {
				description: "youtubeImport: no such running import or item of yours on this channel (code youtube_import_not_found)",
				content: { "application/json": { schema: ResponseError } },
			},
			"409": {
				description: "youtubeImport: the item's video is already here (code youtube_item_taken)",
				content: { "application/json": { schema: ResponseError } },
			},
			"503": {
				description: "Another request is starting the same file's upload, or a store is unavailable: retry",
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
		// Get authenticated user ID
		const userId = this.getUserId(c);
		// Validated outside the catch-all: a bad request is a 400 with the issues (chanfana), not a 500
		const request = await this.getValidatedData<typeof this.schema>();
		const roles = (this.getAuth(c).payload as { roles?: string[] } | undefined)?.roles ?? null;
		const channelId = c.req.header('channelId') || userId;
		// A channel member's upload belongs to the channel's owner (lib/channelAccess.ts)
		return initiateUpload(c, { userId, roles, channelId, ...uploadIdentity(c, userId) }, request.body as InitiateBody);
	}
}

/**
 * Who starts an upload: the signed-in uploader (the endpoint below), or an admin importing into any
 * channel (wiki TOOLS-ADMIN TA-5, api-videos /internal/admin/import/initiate via admin-api).
 * `adminImport` skips the Studio draft limit and marks the TUS session so its create skips the tier
 * gate (middleware/upload-limits.ts); the edge limiter and the session gate never see the internal route.
 */
export interface UploadWho {
	/** Who uploads: owns the TUS session and the file claim */
	userId: string;
	roles: string[] | null;
	channelId: string;
	/** The channel owner (the video's owner) */
	ownerId: string;
	/** Set when someone other than the owner uploads (a channel member, or an importing admin) */
	uploadedBy?: string;
	adminImport?: boolean;
	/** The whole file's SHA-256 as the importer read it (TranscodeJobMessage.sha256) */
	sourceSha256?: string;
	/** The import item's video: goes on with it (any admin, any fingerprint of the file) while it can */
	continueVideoId?: string;
}

export async function initiateUpload(c: AppContext, who: UploadWho, input: InitiateBody): Promise<Response> {
	const { userId, channelId, ownerId, uploadedBy } = who;
	// An active category of the admin-managed list (400 unknown_category / retired_category)
	const refused = categoryRefusal(c, input.category);
	if (refused) return refused;
	try {
		const body = input;
		let { title, description, isPublic, visibility, isDraft, tags, titleLocalized, descriptionLocalized, category, fingerprint, categorySuggestionKey } = body;
		const { fileSize, mimeType, thumbnail, format, youtubeImport } = body;

		// Validate required fields
		if (!fileSize || fileSize <= 0) {
			return c.json({
				success: false,
				error: "Invalid file size: must be a positive number"
			}, 400);
		}

		if (!mimeType || !mimeType.startsWith('video/')) {
			return c.json({
				success: false,
				error: "Invalid MIME type: must be a video format (e.g., video/mp4)"
			}, 400);
		}

		// Age-restricted / made for kids (switch ageRules); a Move from YouTube item decides its own
		const flags = youtubeImport ? {} : { ageRestricted: input.ageRestricted, madeForKids: input.madeForKids };
		const flagsRefused = await contentFlagRefusal(c, flags);
		if (flagsRefused) return flagsRefused;

		// Move from YouTube: the item's snapshot decides the metadata (lib/youtube-import/service.ts)
		let imported: ImportUpload | null = null;
		if (youtubeImport) {
			try {
				imported = await prepareImportUpload(c.env as unknown as YtEnv, { userId, roles: who.roles }, channelId, youtubeImport as { importId: string; itemId: string });
			} catch (error) {
				if (error instanceof YtHttpError) return c.json({ success: false, code: error.code, error: error.message }, error.status as 404);
				throw error;
			}
			const m = imported.metadata;
			title = m.title;
			description = m.description;
			tags = m.tags;
			titleLocalized = m.titleLocalized;
			descriptionLocalized = m.descriptionLocalized;
			visibility = m.visibility;
			isPublic = m.visibility === 'public';
			isDraft = false;
			category = undefined;
			categorySuggestionKey = undefined;
			// The item is the claim: retrying it reuses its video (below), not a file fingerprint
			fingerprint = undefined;
		}
		// Record fields only an import sets. On a tier where imports are free the upload limits give this
		// session back at once (middleware/upload-limits.ts): the record says so, so no later failure gives it back
		// again (lib/uploads/lifecycle.ts claimSessionRefund)
		const tierNow = (c.get('creatorTier' as never) as { tier?: { importCountsAgainstLimits?: boolean } } | undefined)?.tier;
		const importFields = imported
			? {
				...(tierNow?.importCountsAgainstLimits === false ? { uploadUncharged: true as const } : {}),
				importedFrom: imported.metadata.importedFrom,
				...(imported.metadata.language ? { language: imported.metadata.language } : {}),
				...(imported.metadata.publishedAt ? { publishedAt: imported.metadata.publishedAt } : {}),
				...(imported.metadata.commentSettings ? { commentSettings: imported.metadata.commentSettings } : {}),
			}
			: {};
		if (fingerprint && fingerprint.size !== fileSize) {
			return c.json({ success: false, error: "fingerprint.size must equal fileSize" }, 400);
		}

		// Studio drafts are limited per plan (lib/studioLimits.ts)
		if (isDraft && channelId !== userId && !who.adminImport) {
			const counts = await channelContentCounts(c.env as never, channelId);
			const limit = await checkDraftAllowed(c.env, { userId, channelId, drafts: counts?.value.drafts ?? 0 });
			if (limit) return c.json(limit, 402);
		}

		const bunnyKey = await requireSecret(c.env["bunny-stream-key"], 'bunny-stream-key');
		const libraryIdRaw = await requireSecret(c.env.bunny_stream_library_id, 'bunny_stream_library_id');
		const libraryId = parseInt(libraryIdRaw, 10);

		if (isNaN(libraryId)) {
			return c.json({
				success: false,
				error: "Bunny Stream library ID is invalid"
			}, 500);
		}

		const bunnyStream = new stream(bunnyKey).forEnv(c.env);
		type VideoType = z.infer<typeof BusinessVideo>;
		const bucket = c.env.videos;
		if (!bucket) {
			logger.error('[UploadInitiate] R2 bucket binding not available');
			throw new Error('R2 bucket binding "videos" is not configured');
		}
		const repository = new R2Repository<VideoType>(bucket);
		// The claim: the file's fingerprint, or for a Move from YouTube item the item itself, so
		// two parallel initiates of one item make one video (the second reuses it)
		const claimKey = imported
			? await youtubeItemClaimKey(imported.importRow.id, imported.item.id)
			: fingerprint
				? await fingerprintKey(channelId, userId, fingerprint)
				: undefined;

		// Metadata the uploader entered (applied on create and on reuse)
		const metadata = {
			title,
			description: description || '',
			// A draft is always private (docs/specs/CREATOR-STUDIO.md §4.4.1); unlisted is D-SEO-5
			...uploadVisibility(isDraft, visibility, isPublic),
			...(isDraft ? { isDraft: true } : {}),
			tags: cleanTagList(tags),
			...(titleLocalized && { titleLocalized }),
			...(descriptionLocalized && { descriptionLocalized }),
			// A category submitted with the form is the uploader's (confirming or replacing the AI suggestion)
			...(category && { category, categorySource: 'uploader' as const }),
			...(format && format !== 'auto' && { format }),
			fileSize,
			originalFormat: mimeType,
			...contentFlagFields(flags),
			...importFields,
		};

		/** The record `create` wrote */
		let created: PlaceholderRecord | null = null;
		// Creates the Bunny video and its record (the claim, when there is
		// one, guarantees this runs once per file).
		const create = async (reserveVideoId?: (videoId: string) => Promise<void>): Promise<string> => {
			// Our own id; Bunny gets a video only when the Delivery settings send uploads there (lib/media/ingest.ts)
			const plan = await planIngest(c.env as never, channelId, async () => {
				const collectionId = await uploadCollection(c.env, bunnyStream, libraryId, channelId, ownerId);
				const bunnyVideo = await bunnyStream.createVideo(libraryId, {
					title,
					collectionId, // Add to collection if available
					thumbnailTime: 0,
				});
				// Ours: the reaper may remove it if its record never lands (lib/uploads/reaper.ts)
				await markUploadCreated(c.env.global_settings, bunnyVideo.guid, { userId, channelId });
				return { guid: bunnyVideo.guid, libraryId };
			});
			const videoId = plan.videoId;
			const thumb = await processThumbnail(c, userId, videoId, thumbnail, plan.bunny?.guid);
			const now = new Date().toISOString();
			// Same record as a bulk upload (lib/upload/uploadRecord.ts). Without a
			// stored thumbnail there is no thumbnail URL until Bunny's exists.
			const video = {
				...createUploadRecord({
					videoId,
					title,
					description,
					// A channel member's upload belongs to the channel's owner (lib/channelAccess.ts)
					userId: ownerId,
					uploadedBy,
					channelId,
					...uploadVisibility(isDraft, visibility, isPublic),
					tags,
					titleLocalized,
					descriptionLocalized,
					category,
					...(category && { categorySource: 'uploader' as const }),
					format,
					...flags,
					fileSize,
					mimeType,
					customThumbnail: thumb.custom ? { url: thumb.thumbnailUrl, type: thumb.thumbnailType, sizes: thumb.thumbnailSizes } : undefined,
					bunnyHostname: c.env.bunny_hostname,
					bunnyLibraryId: libraryId,
					media: plan.media,
					now: new Date(now),
				}),
				...(claimKey ? { uploadFingerprint: claimKey, lastInitiateAt: now } : {}),
				...sourceFileOf(body.fingerprint),
				...(who.sourceSha256 ? { sourceSha256: who.sourceSha256 } : {}),
				...(isDraft ? { isDraft: true } : {}),
				// An admin's import (wiki TOOLS-ADMIN TA-5): no plan limit applies to it, now or after the upload
				// (lib/uploads/owner-limits.ts lengthLimitApplies), and no session of the owner's was counted
				...(who.adminImport ? { adminImport: true } : {}),
				...importFields,
			};
			try {
				await reserveVideoId?.(videoId);
				await repository.putObject(videoId, video as VideoType);
				created = video as unknown as PlaceholderRecord;
				logger.debug('[UploadInitiate] Video metadata saved to R2', { videoId, channelId, fingerprinted: !!claimKey });
			} catch (error) {
				// The Bunny video has no record now: the reaper's orphan sweep removes it.
				logger.error('[UploadInitiate] Failed to save video metadata to R2', {
					videoId,
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}

			// AI category (queued, never blocks the upload): adopt the form's suggestion and record
			// what the uploader kept; without a category and without a suggestion, request one
			adoptOrRequestSuggestion(c, { videoId, userId, channelId, category: category ?? null, draftKey: categorySuggestionKey });

			// Send analytics event for upload initiation
			const queue = new Queue(c.env.queue);
			await queue.send(MessageType.VideoUploadStarted, {
				videoId,
				userId,
				channelId,
				title,
				fileSize,
				mimeType,
				timestamp: now,
			});

			// AI moderation of the metadata (queued, never fails the upload). Only a newly
			// created record is scanned: a replayed initiate that reuses it does not get here.
			scanInBackground(c, { surface: 'video_metadata', event: 'create', subjectId: videoId, authorId: userId, channelId, text: videoScanText(video), about: videoScanAbout(video) });
			return videoId;
		};

		const claimDeps = {
			store: c.env.global_settings as never,
			userId,
			channelId,
			check: (id: string) => checkReusable(c.env as never, id, { ownerId, uploadedBy, channelId, adminImport: who.adminImport }),
			create,
		};
		let videoId: string;
		let reused = false;
		// An import item whose video already finished uploading is not uploaded twice
		const itemVideo = imported?.item.video_id ?? null;
		if (itemVideo) {
			const verdict = await checkReusable(c.env as never, itemVideo, { ownerId, uploadedBy, channelId });
			if (verdict.kind !== 'reuse' && (verdict.why === 'finished' || verdict.why === 'finished at Bunny')) {
				return c.json({ success: false, code: 'youtube_item_taken', error: 'This video is already here' }, 409);
			}
		}
		// An import item's unfinished video takes its file again, whichever admin sends it
		const continues = who.continueVideoId ? await checkReusable(c.env as never, who.continueVideoId, { ownerId, uploadedBy, channelId, adminImport: who.adminImport }) : null;
		if (who.adminImport && continues?.kind === 'replace' && (continues.why === 'finished' || continues.why === 'finished at Bunny')) {
			return apiError(c, 409, 'already_imported', { error: 'This file is already in this channel' });
		}
		if (who.continueVideoId && continues?.kind === 'reuse') {
			videoId = who.continueVideoId;
			reused = true;
		} else if (claimKey) {
			const outcome = await initiateOnce(claimKey, claimDeps);
			videoId = outcome.videoId;
			reused = outcome.reused;
			if (outcome.replaced) logger.debug('[UploadInitiate] Earlier video of this file not reusable; created a new one', { videoId, why: outcome.replaced });
		} else {
			videoId = await create();
		}

		let stored: PlaceholderRecord | null = null;
		let thumbnailUrl: string | undefined;
		let thumbnailSizes: Record<string, string> | undefined;
		let sameUploader = true;
		let reuse: { video: unknown; previous: unknown } | null = null;
		if (reused) {
			// Same video again: latest metadata (and thumbnail, when one was sent)
			for (let attempt = 0; reused; attempt++) {
				const thumb = thumbnail?.data ? await processThumbnail(c, userId, videoId, thumbnail) : null;
				const nowIso = new Date().toISOString();
				const result = await patchVideo(repository, videoId, (fresh) => {
					const fields = reuseFields(fresh as unknown as PlaceholderRecord, metadata, nowIso, { adminImport: who.adminImport });
					if (!fields) return false;
					// The import's new session: its hash, and who sends the file now (the session restored from the record is theirs, tusProxy.ts)
					Object.assign(fields, sourceFileOf(body.fingerprint));
					if (who.adminImport) Object.assign(fields, { sourceSha256: who.sourceSha256, uploadedBy, adminImport: true });
					if (thumb?.custom) Object.assign(fields, { thumbnailUrl: thumb.thumbnailUrl, thumbnailType: thumb.thumbnailType, thumbnailSizes: thumb.thumbnailSizes, thumbnailSource: 'selected' });
					return fields as Partial<VideoType>;
				}, { ownerId });
				if (result.status !== 'ok') {
					logger.warn('[UploadInitiate] Reused video vanished while updating it', { videoId, status: result.status });
					return c.json({ success: false, error: 'Upload could not be started, retry' }, 503);
				}
				if (result.changed) {
					reuse = result;
					break;
				}
				// It finished, or was refused as too long, between the check and this write: not reused.
				// Finished: an import item or an admin's continued import is not uploaded twice (the 409s above)
				const status = (result.video as { uploadStatus?: string }).uploadStatus;
				const finished = status === 'processing' || status === 'ready';
				if (imported && finished) return apiError(c, 409, 'youtube_item_taken', { error: 'This video is already here' });
				if (who.adminImport && who.continueVideoId === videoId && finished) return apiError(c, 409, 'already_imported', { error: 'This file is already in this channel' });
				logger.debug('[UploadInitiate] Earlier video stopped being reusable; a new one', { videoId });
				if (claimKey && attempt === 0) {
					// Through the claim again: it is replaced (and bound to the new video) atomically, so a retry of this
					// initiate finds the new video, and a concurrent initiate of the same file shares it
					const again = await initiateOnce(claimKey, claimDeps);
					videoId = again.videoId;
					reused = again.reused;
				} else {
					// A new video, counted like any other upload (the answer's `reused` is what gives a session back)
					videoId = await create();
					reused = false;
				}
			}
		}
		// An import's title was not typed here: kept whole, and flagged for an admin when it is over the cap
		if (imported || who.adminImport) flagOverlongImportTitle(c.env, executionCtxOf(c), videoId, { title, titleLocalized });
		// The import item is bound to the video this initiate ends with
		if (imported) {
			if (!(await recordImportUpload(c.env as unknown as YtEnv, imported, videoId))) {
				return c.json({ success: false, code: 'youtube_item_taken', error: 'This video is already here' }, 409);
			}
			// A valid item: the upload limits may give this session back (middleware/upload-limits.ts)
			confirmYoutubeImportItem(c);
		}
		if (reuse) {
			stored = reuse.video as unknown as PlaceholderRecord;
			const before = reuse.previous as unknown as PlaceholderRecord;
			sameUploader = (before.uploadedBy ?? before.userId) === userId;
			// The earlier initiate may have left its Bunny video outside its collection
			const reusedGuid = bunnyRef(stored as never);
			if (reusedGuid) await fileReusedVideo(c.env, bunnyStream, libraryId, reusedGuid, channelId, ownerId);
			thumbnailUrl = stored.thumbnailUrl as string | undefined;
			thumbnailSizes = stored.thumbnailSizes as Record<string, string> | undefined;
		} else {
			// Not reused: this request wrote it
			stored = created;
			thumbnailUrl = stored?.thumbnailUrl as string | undefined;
			thumbnailSizes = stored?.thumbnailSizes as Record<string, string> | undefined;
		}

		// A video scheduled on YouTube is published here at the same time (never announced as new before then)
		if (imported?.scheduleAt && stored && !(stored as { scheduledPublishStatus?: string }).scheduledPublishStatus) {
			await scheduleImported(c, repository as never, videoId, ownerId, userId, imported.scheduleAt);
		}

		// TUS proxy session (no Bunny credentials reach the client); for a
		// reused video also its earlier upload, resumed at Bunny's offset.
		const opened = issueTusSession(c.env.TUS_SESSIONS, {
			libraryId,
			bunnyKey,
			userId,
			channelId,
			videoId,
			video: reused ? stored : null,
			resume: sameUploader,
			toR2: !uploadsToBunny(stored as never),
			// The request's own: a YouTube item is claimed without it. An admin's import is held to its whole-file hash
			...(who.adminImport ? { adminImport: true } : { fingerprint: body.fingerprint }),
		});
		const [session, finish] = await Promise.all([opened, finishByOfOpened(c.env as never)]);

		return c.json({
			success: true,
			result: {
				videoId,
				tusSessionId: session.tusSessionId, // Client uses this to access TUS proxy
				...(session.tusUploadId ? { tusUploadId: session.tusUploadId, ...session.earlierFile } : {}),
				chunkSize: session.chunkSize,
				minChunkSize: MIN_TUS_CHUNK_BYTES,
				resumable: session.resumable,
				expiresAt: session.expiresAt,
				...finish,
				reused,
				// Thumbnail fields (a stored thumbnail only; Bunny's comes once the video plays)
				thumbnailUrl: thumbnailUrl || undefined,
				thumbnailSizes,
				// Legacy fields for backward compatibility
				libraryId,
				status: 'uploading',
				message: reused ? 'Unfinished upload of this file reused. Use tusSessionId (and tusUploadId) with TUS proxy.' : 'Upload initiated successfully. Use tusSessionId with TUS proxy.',
			},
		});

	} catch (error) {
		// The admin router translates transient storage failures to busy with Retry-After.
		if (who.adminImport && isTransientStorageError(error)) throw error;
		if (error instanceof UploadClaimBusyError) {
			c.header('Retry-After', '3');
			return c.json({ success: false, error: error.message, retryable: true }, 503);
		}
		logger.error("Upload initiate error:", {
			message: error instanceof Error ? error.message : String(error),
			stack: error instanceof Error ? error.stack : undefined,
			name: error instanceof Error ? error.name : undefined,
		});

		const errorMessage = error instanceof Error ? error.message : String(error);
		// The Errors page gets the caught error (message and stack), not a bare "HTTP 500": with the
		// X-Error-Ref set here the request wrapper (withErrorReporting) does not record it again.
		// QA kept 138 "HTTP 500" events on this route with no cause (2026-11-10..13).
		let ctx: { waitUntil(p: Promise<unknown>): void } | undefined;
		try {
			ctx = c.executionCtx;
		} catch {
			ctx = undefined;
		}
		const reference = reportServerError('api-videos', c.env as never, ctx, error, {
			route: c.req.path,
			method: c.req.method,
			status: 500,
			extra: { step: 'upload-initiate' },
		});
		c.header('X-Error-Ref', reference);
		return c.json({
			success: false,
			error: "Failed to initiate upload",
			details: errorMessage,
			reference,
		}, 500);
	}
}

/**
 * Schedules an imported video that YouTube had scheduled: at its YouTube
 * time, or in a few minutes when that is closer than scheduling allows. One
 * more than a year away stays private, unscheduled.
 */
async function scheduleImported(c: AppContext, repository: R2Repository<any>, videoId: string, ownerId: string, userId: string, at: string): Promise<void> {
	const now = new Date();
	let date = new Date(at);
	const problem = scheduleDateProblem(date, now);
	if (problem === 'too_far' || problem === 'invalid') return;
	if (problem === 'too_soon') date = new Date(now.getTime() + 6 * 60_000);
	const saved = await patchVideo(repository, videoId, (fresh: any) => {
		if (fresh.isPublic || fresh.scheduledPublishStatus || fresh.premiereHold) return false;
		applySchedule(fresh, { date, timezone: 'UTC', userId, now });
		return {};
	}, { ownerId });
	if (saved.status === 'ok' && saved.changed) {
		await announceSchedule(c.env as never, saved.video as never, { date, timezone: 'UTC', notifyOnPublish: false, userId });
	}
}

/**
 * Store a thumbnail sent with the initiate (custom image or an extracted
 * frame) where the Delivery settings store custom thumbnails (lib/thumbnail/store.ts);
 * without one, the provider's automatic frame follows once the video is ready
 * (Bunny's next to its playlist, under its GUID; R2's from the transcode).
 */
async function processThumbnail(
	c: AppContext,
	userId: string,
	videoId: string,
	thumbnail: { type?: 'auto' | 'custom'; data?: string; position?: number; filename?: string; video?: { width?: number; height?: number } } | undefined,
	bunnyGuid?: string | null,
): Promise<{ thumbnailUrl: string; thumbnailType: 'auto' | 'custom'; thumbnailSizes?: Record<string, string>; custom: boolean }> {
	const fallback = { thumbnailUrl: bunnyGuid ? `https://${c.env.bunny_hostname}/${bunnyGuid}/thumbnail.jpg` : '', thumbnailType: 'auto' as const, custom: false };
	if (!thumbnail?.data) return fallback;
	try {
		logger.debug('[UploadInitiate] Processing thumbnail', { videoId, thumbnailType: thumbnail.type, position: thumbnail.position });
		// Process base64 thumbnail data (validates and converts to ArrayBuffer)
		const processed = await thumbnailProcessor.processBase64(thumbnail.data, thumbnail.filename || 'thumbnail.jpg');
		// Never store a thumbnail of another shape than the video's: Bunny's own frame is used instead
		const shape = checkThumbnailShape(imageSize(new Uint8Array(processed.original)), videoSizeOf(thumbnail.video));
		if (!shape.ok) {
			logger.warn('[UploadInitiate] Thumbnail dropped: wrong shape, using the automatic frame', { videoId, expected: shape.expected, actual: shape.actual });
			return fallback;
		}
		const picture = cleanPicture(processed.original);
		if (!picture) {
			logger.info('[UploadInitiate] Thumbnail dropped: not a whole picture, using the automatic frame', { videoId });
			return fallback;
		}
		const stored = await storeCustomThumbnail(c.env as never, videoId, picture);
		await recordImageOwner(c.env, stored.thumbnailUrl, {
			kind: 'video_thumbnail', ownerId: userId, mediaHost: c.env.MEDIA_PUBLIC_HOST,
		});
		logger.debug('[UploadInitiate] Thumbnail stored', { videoId, store: stored.store, sizes: Object.keys(stored.thumbnailSizes) });
		return { thumbnailUrl: stored.thumbnailUrl, thumbnailType: thumbnail.type ?? 'custom', thumbnailSizes: stored.thumbnailSizes, custom: true };
	} catch (error) {
		logger.error('[UploadInitiate] Thumbnail processing failed', {
			videoId,
			thumbnailType: thumbnail.type,
			error: error instanceof Error ? error.message : String(error),
		});
		// Continue without thumbnail, will fall back to Bunny.net auto-generated
		return fallback;
	}
}

