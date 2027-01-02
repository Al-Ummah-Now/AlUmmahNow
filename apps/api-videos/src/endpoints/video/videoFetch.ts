import { can, channelRoleOf, featureGate, publishedSubtitleTracks, SITE_LOCALES, STUDIO_VIDEO_STATUSES, VIDEO_FAILURE_REASONS, studioTranscodeState, studioVideoStatus, type SiteLocale, type SubtitleTrack } from '@al-ummah/shared-types';
import { clearIsHidden } from '../../lib/blur-women';
import { answerMayNameClear, clearOf } from '../../middleware/blur-guard';
import { publishedCaptionSources } from '../../lib/captions/sources';
import { selectedThumbnailChoice, thumbnailChoicesFor } from '../../lib/media/thumbnail-choices';
import { privateAnswer } from '../../lib/private-answer';
import { kidsRulesApply, withEffectiveComments } from '../../lib/contentFlags';
import { readPlaybackInputs, withPlayback } from '../../lib/media/playback';
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Video as BusinessVideo, Channel as BusinessChannel, ResponseError } from "../../lib/types";
import { LikeView, VideoView } from "../../lib/model/view";
import { transformVideoToView, uploaderFields } from "../../lib/transformations";
import R2Repository from "../../lib/r2Repo";
import { logger } from '../../lib/logger';
import { OptionalAuthRoute, AppContext } from '../../base';
import { GONE_BODY, isPurged } from '../../lib/gone';
import { isVideoRemoved } from '../../lib/visibility';
import type { MediaVideo } from '../../lib/media/r2-delivery';
import { studioProcessingFailures } from '../../lib/media/studio-reprocess';
import { resolveSourceVideoAttribution } from '../../lib/studio/shorts';
import { videoReadAccess } from '../../lib/videoReadAccess';
import { readCopyOwnersAhead } from '../../middleware/bunny-signing';
import { siteCanonicalIndex, siteLinkIn } from '../../lib/sites/canonical';
import { readCreditsAhead } from '../../lib/credits';
import { commentApprovalRequired } from '../../lib/platform/limits';
import { videoAdsAllowed } from '../../lib/ads/video';
import { waitUntilOf } from '../../lib/search/ownership';
import { servedTracks } from '../../lib/subtitles/tracks';
import { likesAskForChannels, ownLikes } from '../../lib/answerFields';
import { channelsActedFor } from '../../lib/channelAccess';

const EditableVideoView = VideoView.extend({
    studioStatus: z.enum(STUDIO_VIDEO_STATUSES).optional().describe("Channel members' editor view status"),
    studioTranscode: z.enum(['queued', 'transcoding']).optional().describe('Active transcode state in the channel member’s editor view'),
    processingFailure: z.object({
        reason: z.enum(VIDEO_FAILURE_REASONS),
        recovery: z.enum(['process_again', 'upload_again', 'contact_team']),
    }).optional().describe("Channel members' editor view recovery options after a processing failure"),
    channelSite: z.object({
        channelId: z.string(),
        primaryHost: z.string(),
        primaryKind: z.enum(['subdomain', 'custom']),
        locales: z.array(z.enum(SITE_LOCALES as [SiteLocale, ...SiteLocale[]])),
    }).nullable().optional().describe("The channel's live scholar site, as GET /api/sites/by-channel/:channelId answers; null when it has none. Left out when it could not be read: ask that path then"),
    likes: z.array(LikeView).optional().describe("The asking viewer's own likes, one for each channel they liked it as; empty when signed out. The number of all likes is likesCount"),
    adsAllowed: z.boolean().optional().describe("Whether an ad may be beside this video (docs/features/ads.md). Missing means no"),
});

export class VideoFetch extends OptionalAuthRoute {
	schema = {
		tags: ["Videos"],
		summary: "Get a single video by id",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
			}),
			query: z.object({
				for: z.enum(["edit"]).optional().describe("edit: the editor's view with the stored settings and thumbnails. Use the playback endpoint to play"),
			}),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Returns a single video if found. For playback, allowDownloads resolves the video override, then the channel default (true when both are omitted). With ?for=edit it returns the stored override, if set.",
				content: {
					"application/json": {
						schema: EditableVideoView,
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
			"410": {
				description: "Video was deleted and purged (no longer restorable)",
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

		// Retrieve the validated slug
		const { id } = request.params;
		const userId = this.getUserId(c);

		// Implement your own object fetch here
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof BusinessVideo> & Pick<MediaVideo, 'r2'> & { subtitles?: SubtitleTrack[] };
		const repository = new R2Repository<VideoType>(bucket);
		// The playback settings and health don't depend on the video: read beside it, not after it
		const forEdit = request.query?.for === 'edit';
		const [video, playbackInputs] = await Promise.all([
			repository.getObject(id),
			forEdit ? undefined : readPlaybackInputs(c.env as never),
			// Kept in this isolate, and asked for again below: read here so that nothing below waits for it
			forEdit ? undefined : commentApprovalRequired(c.env),
		]);

		const exists = video !== null;

		if (!exists) {
			// Purged (deleted, then removed for good): 410, so search engines drop it (lib/gone.ts)
			if (await isPurged(c.env as never, 'video', id)) return c.json(GONE_BODY, 410);
			return c.json(
				{
					success: false,
					error: "Object not found",
				},
				404
			);
		}

		// Check if video is deleted (soft delete)
		if (video.isDeleted) {
			logger.debug('[VideoFetch] Video is deleted', { videoId: id });
			return c.json(
				{
					success: false,
					error: "Object not found",
				},
				404
			);
		}

		// Hidden by moderation, in a deleted channel, or an internal record: blocks everyone
		if (isVideoRemoved(video)) {
			logger.debug('[VideoFetch] Video is hidden', { videoId: id });
			return c.json(
				{
					success: false,
					error: "Object not found",
				},
				404
			);
		}

		// Check privacy permissions
		// Anyone else may open it only when it is open to anyone (shared rule, #1241): public or
		// unlisted, released and ready. Private, draft, scheduled and still-processing videos: the
		// owner, or a channel member allowed to see private videos (lib/channelAccess.ts). One rule for every by-id read, captions included (lib/videoReadAccess.ts).
		if (!(await videoReadAccess(c.env, video, userId))) {
			return c.json(
				{
					success: false,
					error: "Object not found", // Don't reveal that private video exists
				},
				404
			);
		}

		// What else the answer needs of this video, read beside its channel. Only for someone who may open it
		readCreditsAhead(c, id);
		const reads = Promise.all([
			!forEdit && video.subtitles?.length ? publishedCaptionSources(c.env.subtitles, id, publishedSubtitleTracks(video.subtitles)) : undefined,
			// Viewer attribution ("From: full video", wiki AUN-SHORTS-EXTRACT SE10):
			// exposed only when includeSourceLink !== false and the source is public or unlisted and not deleted/held
			video.extractedFrom ? resolveSourceVideoAttribution(c.env.videos, video.extractedFrom) : undefined,
			readCopyOwnersAhead(c.env, video),
			// A site that can't be read is left out of the answer, never the video
			!forEdit && video.channelId
				? siteCanonicalIndex(c.env as never).catch((error) => {
					logger.warn('[VideoFetch] Could not read the channel sites', { videoId: id, error: error instanceof Error ? error.message : String(error) });
					return undefined;
				})
				: undefined,
			forEdit ? undefined : videoAdsAllowed(c.env as never, { ...video, id } as never),
			likesAskForChannels(video.likes, userId) ? channelsActedFor(c.env, userId!, c.get('channelId' as never)) : undefined,
		]);
		reads.catch(() => undefined); // answered below, once the channel is read

		// Fetch channel data to populate channelName, channelAvatarUrl, and channelCoverUrl
		let channel = null;
		let channelReadFailed = false;
		if (video.channelId) {
			try {
				const channelBucket = c.env.channels;
				type ChannelType = z.infer<typeof BusinessChannel>;
				const channelRepository = new R2Repository<ChannelType>(channelBucket);
				channel = await channelRepository.getObject(video.channelId);

				if (channel) {
					logger.debug('[VideoFetch] Channel fetched successfully', {
						videoId: video.id,
						channelId: video.channelId,
						channelName: channel.name
					});
				} else {
					logger.debug('[VideoFetch] Channel not found', {
						videoId: video.id,
						channelId: video.channelId
					});
				}
			} catch (error) {
				channelReadFailed = true;
				logger.error('[VideoFetch] Error fetching channel data', {
					videoId: video.id,
					channelId: video.channelId,
					error: error instanceof Error ? error.message : String(error)
				});
				// Continue without channel data - transformation will use empty values
			}
		}

		// Transform to view model for response with channel data
		// R2 beside Bunny (epic #687): the API picks the source; playUrl/thumbnailUrl are that source's
		// and delivery.source labels it (lib/media/playback.ts). Players never choose.
		const [sources, sourceVideo, , sites, adsAllowed, actedFor] = await reads;
		const baseView: z.infer<typeof EditableVideoView> = {
			...transformVideoToView(video, channel),
			...uploaderFields(video, channel, userId),
			likes: ownLikes(video.likes, userId, actedFor),
		};
		const mayEdit = !!userId && (channel ? can(channelRoleOf(channel, userId), 'video.edit') : video.userId === userId);
		// Blurred (docs/features/blur-women.md): `for=edit` names the clear version's files only for those who edit the video
		const clearHidden = !mayEdit && (await clearIsHidden(c.env, video as never));
		if (forEdit && mayEdit) answerMayNameClear(c, clearOf(video as never));
		const videoView: z.infer<typeof EditableVideoView> = forEdit && !clearHidden
			? Object.assign(baseView, { delivery: { source: 'bunny' as const } })
			: await withPlayback(c.env as never, video as never, baseView, 'video', playbackInputs);

		videoView.thumbnailChoices = clearHidden ? [] : await thumbnailChoicesFor(c.env as never, video as never).catch((error) => {
			logger.warn('[VideoFetch] Could not load thumbnail choices', { videoId: id, error });
			return [];
		});
		if (forEdit && videoView.thumbnailChoices[0]?.startsWith(`https://${c.env.MEDIA_PUBLIC_HOST}/`)) {
			videoView.selectedThumbnailChoice = await selectedThumbnailChoice(video as never);
		}
		if (forEdit && userId && can(channelRoleOf(channel, userId), 'video.view_private')) {
			videoView.studioStatus = studioVideoStatus(video);
			if (videoView.studioStatus === 'processing') videoView.studioTranscode = studioTranscodeState(video);
			videoView.processingFailure = await studioProcessingFailures(c.env, [video])
				.then((failures) => failures.get(id))
				.catch((error) => {
					logger.warn('[VideoFetch] Could not read processing failure', { videoId: id, error: String(error) });
					return undefined;
				});
		}

		if (!forEdit && video.subtitles?.length) {
			Object.assign(videoView, { subtitles: servedTracks(video.subtitles) });
			if (sources && (await featureGate(c.env, 'quranText').catch(() => ({ on: false }))).on) {
				videoView.captionSources = sources;
			}
		}

		// Match download resolution and leave the stored override intact for the editor.
		if (!forEdit) videoView.allowDownloads = video.allowDownloads ?? channel?.defaultAllowDownloads ?? !channelReadFailed;

		// What applies to a viewer; those who edit the video get its own setting, which their app may send back
		if (!forEdit && !mayEdit) videoView.commentSettings = (await withEffectiveComments(c.env, [videoView]))[0].commentSettings;

		// The watch page shows no comments or composer on a video made for kids (wiki E20 §5.5); the editor keeps the stored choice
		if (!forEdit && (await kidsRulesApply(c.env, video))) Object.assign(videoView, { commentSettings: 'off' as const, comments: [], commentsCount: 0 });

		if (adsAllowed !== undefined) videoView.adsAllowed = adsAllowed;
		if (sourceVideo) videoView.sourceVideo = sourceVideo;
		if (sites && video.channelId && !channelReadFailed) videoView.channelSite = siteLinkIn(sites, video.channelId, channel);

		// No queue message: a fetch is not a view (POST /videos/:id/view records views),
		// and per-read messages only cost queue operations and processor invocations.

		// Its playUrl is signed for this caller
		privateAnswer(c);
		return videoView;
	}
}

