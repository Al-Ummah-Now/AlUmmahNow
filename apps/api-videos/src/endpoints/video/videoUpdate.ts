import { textProblem } from '../../lib/textLimits';
import { DuplicateVideoBusy, withDuplicateVideoLeases } from '../../lib/duplicates/leases';
import { bunnyRef } from '../../lib/media/providers';
import { categoryRefusal } from "../../lib/categories";
import { bunnyClientForVideo, type LibraryHints } from '../../lib/bunny/libraries';
import { verifyThumbnailUrl } from "../../lib/thumbnail/repair";
import { unsignedBunnyUrl } from "../../lib/bunny-signing";
import { canOnVideo } from "../../lib/channelAccess";
import { applyContentFlags, applyFormatChoice, isMadeForKids, hasOnlyPlaceholderTitles, kidsCategoryConflict, placeholderTitleSnapshot, type ContentFlagProblem } from "@al-ummah/shared-types";
import { contentFlagProblem, contentFlagRefusal } from '../../lib/contentFlags';
import { Bool, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import { VideoUpdateInput } from "../../lib/model/input";
import { settleTitleReview } from "../../lib/videoTitle";
import { executionCtxOf } from "../../lib/channelComments";
import { tellCollaborators } from "../../lib/collaborationNotices";
import { VideoView } from "../../lib/model/view";
import { blurWomenOn } from '../../lib/blur-women';
import { sameUpload } from '../../lib/image-write-urls';
import { isStandInCover } from '../../lib/media/blur-guard';
import { pinThumbnailChoice } from '../../lib/media/thumbnail-choices';
import { studioFileName, transformVideoToView } from "../../lib/transformations";
import R2Repository from "../../lib/r2Repo";
import { heldForPremiere, premiereFollowsKids } from '../../lib/live/premieres';
import { apiError } from '../../lib/api-error';
import Queue, { MessageType } from "../../lib/queue";
import { logger } from '../../lib/logger';
import { inBackground } from "../../lib/websocket-notify";
import { announceNewVideo } from "../../lib/notification-events";
import { AuthenticatedRoute, AppContext } from '../../base';
import { scanInBackground, videoScanAbout, videoScanText } from '../../lib/moderation-scan';
import { queueEditCheck } from '../../lib/review/scan';
import { recordOwnerCategory, requestVideoSuggestion } from '../../lib/categorySuggestions';
import { recordKeptTags } from '../../lib/tags/from-video';
import { markPublished } from "../../lib/published";
import { applyVisibilityInput } from '../../lib/visibility';
import { agentScopeRefusal, asksForPublic, isListedPublic } from '../../lib/agents/gate';
import { enforceCreatorTerms } from '../../middleware/upload-limits';

export class VideoUpdate extends AuthenticatedRoute {
	schema = {
		tags: ["Videos"],
		summary: "Update a Video",
		description: "🔒 **Authentication Required**: This endpoint requires a valid JWT token in the Authorization header (Bearer <token>).",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
			}),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
			body: {
				content: {
					"application/json": {
						schema: VideoUpdateInput,
					},
				},
			},
		},
		responses: {
			"200": {
				description: "Returns the updated video",
				content: {
					"application/json": {
						schema: z.object({
							success: Bool(),
							result: z.object({
								video: VideoView,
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
			"404": {
				description: "Video not found",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"422": {
				description: "thumbnailUrl refused: code thumbnail_shape (not the video's shape, with expected and actual sizes) or thumbnail_unreadable",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"403": {
				description: "Forbidden - user doesn't own this video",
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
		const { channelId } = request.headers;
		const videoUpdateInput = request.body;
		// Clients echo back the signed URLs they were given; tokens expire, so
		// only the unsigned form is stored (responses sign it again)
		if (typeof videoUpdateInput.thumbnailUrl === 'string') videoUpdateInput.thumbnailUrl = unsignedBunnyUrl(videoUpdateInput.thumbnailUrl);

		// Get authenticated user ID
		const effectiveUserId = this.getUserId(c);

		// Get existing video from storage
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof BusinessVideo>;
		const repository = new R2Repository<VideoType>(bucket);
		const existingVideo = await repository.getObject(id);

		if (!existingVideo) {
			return c.json(
				{
					success: false,
					error: "Video not found",
				},
				404
			);
		}

		// Check ownership - user must own the video to update it
		if (!(await canOnVideo(c.env as never, existingVideo, effectiveUserId, 'video.edit'))) {
			return c.json(
				{
					success: false,
					error: "Forbidden - you can only update your own videos",
				},
				403
			);
		}

		const tooLong = textProblem(videoUpdateInput, existingVideo);
		if (tooLong) return apiError(c, 400, tooLong);

		// The cover shown while women are blurred, sent back unchanged (docs/features/blur-women.md)
		if (videoUpdateInput.thumbnailUrl && (await blurWomenOn(c.env)) && isStandInCover(c.env.MEDIA_PUBLIC_HOST, { ...existingVideo, id } as never, videoUpdateInput.thumbnailUrl)) {
			delete videoUpdateInput.thumbnailUrl;
		}
		// So is an uploaded one, in whatever size it was shown
		if (videoUpdateInput.thumbnailUrl && existingVideo.thumbnailUrl && sameUpload(videoUpdateInput.thumbnailUrl, existingVideo.thumbnailUrl, c.env)) {
			delete videoUpdateInput.thumbnailUrl;
		}

		// Publishing a draft or private video requires accepted Creator Terms when the switch is on
		// (legacy public videos have isPublic === undefined, matching lib/visibility.ts)
		const wasClosed = existingVideo.isDraft === true || (existingVideo.isPublic === false && existingVideo.isUnlisted !== true);
		const opensVideo =
			videoUpdateInput.visibility === 'public' ||
			videoUpdateInput.visibility === 'unlisted' ||
			videoUpdateInput.isPublic === true ||
			videoUpdateInput.isUnlisted === true;
		if (wasClosed && opensVideo) {
			const termsRefused = await enforceCreatorTerms(c, effectiveUserId);
			if (termsRefused) return termsRefused;
		}
		// An agent makes an existing video public only with videos:publish (AUN-AGENTS §4.3)
		if (!isListedPublic(existingVideo) && asksForPublic(videoUpdateInput)) {
			const scopeRefused = agentScopeRefusal(c, 'videos:publish');
			if (scopeRefused) return scopeRefused;
		}

		// An active category, or the (possibly retired) one the video already has
		const refused = categoryRefusal(c, videoUpdateInput.category, existingVideo.category);
		if (refused) return refused;

		// Age-restricted / made for kids (switch ageRules, lib/contentFlags.ts)
		const flags = { ageRestricted: videoUpdateInput.ageRestricted, madeForKids: videoUpdateInput.madeForKids };
		const flagsRefused = await contentFlagRefusal(c, flags, videoUpdateInput.category === undefined ? existingVideo : { ...existingVideo, category: videoUpdateInput.category });
		if (flagsRefused) return flagsRefused;
		const kidsConflict = kidsCategoryConflict(existingVideo, videoUpdateInput.category);
		if (kidsConflict) return contentFlagProblem(c, kidsConflict);

		// A new thumbnail must have the video's shape (lib/thumbnail/shape.ts)
		let thumbnailType: 'auto' | 'custom' | undefined;
		if (videoUpdateInput.thumbnailUrl !== undefined && videoUpdateInput.thumbnailUrl !== existingVideo.thumbnailUrl) {
			const subject = { ...existingVideo, id };
			const pinned = await pinThumbnailChoice(c.env as never, subject as never, videoUpdateInput.thumbnailUrl);
			if (pinned === null) {
				return apiError(c, 422, 'thumbnail_unreadable', { error: 'This thumbnail choice is no longer available. Refresh to see the latest choices.' });
			}
			if (pinned) videoUpdateInput.thumbnailUrl = pinned;
			const verdict = pinned ? { ok: true, type: 'auto' as const } :
				await verifyThumbnailUrl(c.env as never, subject as never, videoUpdateInput.thumbnailUrl);
			if (!verdict.ok) {
				logger.info('[VideoUpdate] Thumbnail refused', { videoId: id, code: verdict.code });
				return c.json({ success: false, code: verdict.code, error: verdict.error, ...(verdict.expected ? { expected: verdict.expected, actual: verdict.actual } : {}) }, 422);
			}
			thumbnailType = verdict.type;
		}

		// Update the video with new values (applied to the fresh copy on every
		// compare-and-swap attempt, SCALABILITY-AUDIT AV-3)
		const {
			category, tags, format, visibility, allowDownloads, expectedPlaceholderTitle,
			ageRestricted: _ageRestricted, madeForKids: _madeForKids, ...restInput
		} = videoUpdateInput;
		const titleChanged = (record: VideoType) => expectedPlaceholderTitle !== undefined && (
			!hasOnlyPlaceholderTitles(record.title, record.titleLocalized) || placeholderTitleSnapshot(record) !== expectedPlaceholderTitle
		);
		if (titleChanged(existingVideo)) return apiError(c, 409, 'title_changed');
		const applyUpdate = (base: VideoType): VideoType => {
			const next: VideoType = {
			...base,
			...restInput,
			...(allowDownloads !== undefined ? { allowDownloads } : base.allowDownloads !== undefined ? { allowDownloads: base.allowDownloads } : {}),
			dateModified: new Date().toISOString(),
			// Preserve localized fields if provided
			titleLocalized: videoUpdateInput.titleLocalized ?? base.titleLocalized,
			descriptionLocalized: videoUpdateInput.descriptionLocalized ?? base.descriptionLocalized,
			// Tags replace the existing list (cleaned by the schema); omitted keeps current tags
			tags: tags ?? base.tags,
			// Category: undefined keeps current value, null clears it. A category the owner
			// sends is theirs (confirming or replacing an AI suggestion).
			category: category === undefined ? base.category : (category ?? undefined),
			categorySource: category === undefined ? base.categorySource : category ? 'uploader' : undefined,
			};
			// "Upload as Short / as video" wins over detection; 'auto' clears the choice.
			// A choice also resolves an open format issue (admin flag).
			// public | unlisted | private, kept consistent (D-SEO-5)
			applyVisibilityInput(next, { isPublic: videoUpdateInput.isPublic, isUnlisted: videoUpdateInput.isUnlisted, visibility });
			if (format) applyFormatChoice(next, format, { by: 'owner', userId: effectiveUserId, at: next.dateModified });
			if (thumbnailType) {
				// A new thumbnail ends any shape flag on the old one
				next.thumbnailType = thumbnailType;
				next.thumbnailSource = 'selected';
				delete next.importThumbnail;
				delete (next as { thumbnailCheck?: unknown }).thumbnailCheck;
				delete (next as { thumbnailSizes?: unknown }).thumbnailSizes;
			}
			return next;
		};

		logger.debug('[VideoUpdate] Updating video', {
			videoId: id,
			userId: effectiveUserId,
			fields: Object.keys(videoUpdateInput),
		});

		// Update the video in Bunny Stream if title changed
		const bunnyId = bunnyRef(existingVideo as never);
		if (bunnyId && videoUpdateInput.title && videoUpdateInput.title !== existingVideo.title) {
			try {
				// In the video's own library (lib/bunny/libraries.ts), under Bunny's id of the video
				const { client: bunnyStream, libraryId } = await bunnyClientForVideo(c.env as never, existingVideo as LibraryHints);

				await bunnyStream.updateVideo(libraryId, bunnyId, {
					title: videoUpdateInput.title,
				});
			} catch (error) {
				logger.error("Error updating video in Bunny Stream:", error);
				// Continue with local update even if Bunny Stream update fails
			}
		}

		// Waiting for its premiere (wiki E17): its visibility is the premiere's until then
		const changesVisibility = videoUpdateInput.isPublic !== undefined || videoUpdateInput.isUnlisted !== undefined || visibility !== undefined;
		if (changesVisibility && (await heldForPremiere(c.env as never, { ...(existingVideo as object), id } as never))) return apiError(c, 409, 'premiere_scheduled');

		// Save the updated video: a conditional write on the fresh copy, so a
		// concurrent comment, like or view flush is not overwritten
		let previous = existingVideo;
		const commit = () => repository.updateObjectOrReject<true | 'held' | 'title_changed' | ContentFlagProblem>(id, (fresh) => {
			if (fresh.userId !== existingVideo.userId) return { reject: true };
			if (titleChanged(fresh)) return { reject: 'title_changed' };
			// Staff may have locked it, or the other flag been set, since the check above
			const flagProblem = applyContentFlags({ ...fresh, ...(category !== undefined ? { category } : {}) }, flags) ?? kidsCategoryConflict(fresh, category);
			if (flagProblem) return { reject: flagProblem };
			// Held since the check above
			if (changesVisibility && (fresh as { premiereHold?: unknown }).premiereHold) return { reject: 'held' };
			previous = { ...fresh };
			const next = applyUpdate(fresh);
			applyContentFlags(next, flags);
			// Fields the update removed (format 'auto' clears the uploader's
			// choice) must go from the stored copy too: Object.assign only adds
			for (const key of Object.keys(fresh)) {
				if (!(key in next)) delete (fresh as Record<string, unknown>)[key];
			}
			Object.assign(fresh, next);
			// A draft made public is no longer a draft
			// A draft published (as public or unlisted) is no longer a draft
			if (previous.isDraft && (fresh.isPublic !== false || fresh.isUnlisted === true)) fresh.isDraft = false;
			// Made public (and ready): published now, once (lib/published.ts)
			markPublished(previous, fresh, new Date().toISOString());
			return true;
		});
		const saved = await (c.env.SEARCH_DB
			? withDuplicateVideoLeases(c.env.SEARCH_DB, [id], commit)
			: commit()).catch((error: unknown) => {
				if (error instanceof DuplicateVideoBusy) return null;
				throw error;
			});
		if (!saved) return apiError(c, 409, 'job_in_progress');
		const { data: updatedVideo, rejected } = saved;
		if (!updatedVideo) {
			return c.json({ success: false, error: "Video not found" }, 404);
		}
		if (rejected === 'title_changed') return apiError(c, 409, 'title_changed');
		if (rejected === 'held') return apiError(c, 409, 'premiere_scheduled');
		if (rejected && rejected !== true) return contentFlagProblem(c, rejected);
		if (rejected) {
			return c.json({ success: false, error: "Forbidden - you can only update your own videos" }, 403);
		}

		settleTitleReview(c.env, executionCtxOf(c), id, previous, updatedVideo);

		// Held for a premiere: its stream follows a video that became made for kids (marked, or moved to a kids category)
		await premiereFollowsKids(c.env as never, updatedVideo as never);

		// Made for kids now, or no longer: the channels credited on it agreed to another audience (AUN-958)
		if (isMadeForKids(previous) !== isMadeForKids(updatedVideo)) {
			inBackground(c, 'collaborators-told', () => tellCollaborators(c.env as never, 'video', id, 'audience_changed', effectiveUserId, executionCtxOf(c)));
		}

		// Made public after processing: tell subscribers (processor de-duplicates per video)
		if (previous.isPublic === false && updatedVideo.isPublic !== false) {
			inBackground(c, 'video-published', () => announceNewVideo(c.env, { ...updatedVideo, id }));
		}

		// Send queue message for video update
		const queue = new Queue(c.env.queue);
		await queue.send(MessageType.VideoEdit, {
			videoId: id,
			userId: effectiveUserId,
			channelId: channelId,
			timestamp: new Date().toISOString(),
		});

		// Re-scan only when the scanned text changed (title, description, tags, localized variants)
		const textChanged = videoScanText(updatedVideo) !== videoScanText(previous);
		if (textChanged) {
			scanInBackground(c, { surface: 'video_metadata', event: 'edit', subjectId: id, authorId: effectiveUserId, channelId, text: videoScanText(updatedVideo), about: videoScanAbout(updatedVideo) });
			// Pre-publication review: the new text is checked on its own (docs/specs/VIDEO-REVIEW.md §2)
			inBackground(c, 'review-metadata-scan', () => queueEditCheck(c.env as never, id));
		}

		if (tags) inBackground(c, 'tag-suggestions', () => recordKeptTags(c.env, id, updatedVideo.tags ?? [], effectiveUserId));

		// AI category: record what the owner kept; re-suggest when the text changed and no
		// person has chosen a category (queued, never blocks the save)
		if (category !== undefined) recordOwnerCategory(c, id, category ?? null, effectiveUserId);
		const personChose = !!updatedVideo.category && updatedVideo.categorySource !== 'ai';
		if (textChanged && !personChose) {
			requestVideoSuggestion(c, { videoId: id, userId: effectiveUserId, channelId: updatedVideo.channelId, reason: 'edit' });
		}

		// Transform to view model for response
		const videoView = { ...transformVideoToView(updatedVideo), ...studioFileName(updatedVideo) };

		// Return the updated video
		return {
			success: true,
			result: { video: videoView },
		};
	}
}
