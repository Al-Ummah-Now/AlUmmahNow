import { BulkCaptionTitles } from '../endpoints/video/bulkCaptionTitles';
import { BulkTranscribe } from '../endpoints/video/bulkTranscribe';
import { BulkTranslate } from '../endpoints/video/bulkTranslate';
import { CaptionTitleApply, CaptionTitleDismiss, CaptionTitleStatus, CaptionTitleSuggest } from '../endpoints/translate/titleSuggestion';
import { AudioTrackComplete, AudioTrackCreate, AudioTrackDelete, AudioTrackRetry, AudioTrackUpdate, AudioTracksDetect, AudioTracksList } from '../endpoints/audio/audioTracks';
import { VideoQoe } from "../endpoints/video/videoQoe";
import { VideoClearPlayback, VideoPlayback, VideoPlaybackReport } from "../endpoints/video/videoPlayback";
import { VideoAudio } from "../endpoints/video/videoAudio";
import { VideoDownloadCreate } from "../endpoints/downloads/downloads";
import { VideoPublicPlay } from "../endpoints/video/publicPlay";
import { VideoXStream } from "../endpoints/video/xStream";
import { Hono } from 'hono';
import { fromHono } from 'chanfana';

// Video CRUD endpoints
import { VideoCreate } from '../endpoints/video/videoCreate';
import { VideoUpdate } from '../endpoints/video/videoUpdate';
import { VideoDelete } from '../endpoints/video/videoDelete';
import { VideoBulkDelete } from '../endpoints/video/videoBulkDelete';
import { VideoBulkUpdate, VideoBulkUndo } from '../endpoints/video/videoBulkUpdate';
import { VideoFetch } from '../endpoints/video/videoFetch';
import { KidsCheckAsk, KidsCheckGet } from '../endpoints/video/kidsCheck';
import { CategorySuggestionGet, CategorySuggestionRequest } from '../endpoints/video/categorySuggestions';
import { VideosList } from '../endpoints/video/videoList';
import { VideoSearch } from '../endpoints/video/videoSearch';
import { VideoView } from '../endpoints/video/videoView';
import { VideoWatchTime } from '../endpoints/video/videoWatchTime';
import { VideoRetention } from '../endpoints/video/videoRetention';
import { VideoBulkSchedule } from '../endpoints/video/videoBulkStudio';
import { VideoBulkPurge, VideoBulkRestore } from '../endpoints/video/videoTrash';
import { VideoRestore } from '../endpoints/video/videoRestore';
import { VideoPermanentDelete } from '../endpoints/video/videoPermanentDelete';
import { VideoCollaboratorsFetch, VideoCollaboratorsUpdate } from '../endpoints/collaboration/collaborations';
import { VideoUploadStatus } from '../endpoints/video/videoUploadStatus';
import { VideoThumbnailUpload } from '../endpoints/video/videoThumbnailUpload';

// Video upload endpoints
import { VideoUpload } from '../endpoints/video/videoUpload';
import { UploadInitiateEndpoint } from '../endpoints/video/uploadInitiate';
import { UploadCompleteEndpoint } from '../endpoints/video/uploadComplete';
import { UploadPullEndpoint } from '../endpoints/video/uploadPull';
import { UploadFailedEndpoint } from '../endpoints/video/uploadFailed';
import { UploadResumeEndpoint } from '../endpoints/video/uploadResume';
import { UploadBatchInitiateEndpoint } from '../endpoints/video/uploadBatchInitiate';

// Video chapters endpoints
import { VideoPremiereCreate } from '../endpoints/live/premiere';
import { VideoChaptersGet } from '../endpoints/video/chapters';
import { VideoChaptersUpdate } from '../endpoints/video/chaptersUpdate';

// Video subtitles endpoints
import { SubtitlesUpload } from '../endpoints/video/subtitlesUpload';
import { SubtitlesList } from '../endpoints/video/subtitlesList';
import { SubtitlesGet } from '../endpoints/video/subtitlesGet';
import { SubtitlesDownload } from '../endpoints/video/subtitlesDownload';
import { SubtitlesDelete } from '../endpoints/video/subtitlesDelete';
import { SubtitlesSetDefault } from '../endpoints/video/subtitlesSetDefault';
import { SubtitlesPendingAccept, SubtitlesPendingDismiss, SubtitlesPendingGet } from '../endpoints/video/subtitlesPending';
import { VideoTranslatedMetadataGet } from '../endpoints/translate/translate';
import { CaptionJobCancel, CaptionJobCreate, CaptionJobsList, CaptionMinutesGet, CaptionTranslateCreate } from '../endpoints/captions/captionJobs';
import { CaptionVersionDelete, CaptionVersionDownload, CaptionVersionGet, CaptionVersionPublish, CaptionVersionSave, CaptionVersionsList, CaptionVersionUnpublish } from '../endpoints/captions/captionVersions';
import { RenditionFilePut, RenditionsCancel, RenditionsComplete, RenditionsCreate } from '../endpoints/video/renditions';
import { CaptionDraftDelete, CaptionDraftDownload, CaptionDraftGet, CaptionDraftPublish, CaptionDraftSave, CaptionDraftsList, OnDeviceTranscriptSubmit, ReviewTranscriptClaim } from '../endpoints/captions/captionDrafts';
import { VideoRecitationGet, VideoRecitationMetadataPut } from '../endpoints/recitation/recitation';

// Video scheduling endpoints
import { VideoScheduleCreate } from '../endpoints/video/scheduleCreate';
import { VideoScheduleUpdate } from '../endpoints/video/scheduleUpdate';
import { VideoScheduleDelete } from '../endpoints/video/scheduleDelete';
import { VideoScheduleFetch } from '../endpoints/video/scheduleFetch';
import { VideoScheduleList } from '../endpoints/video/scheduleList';
import { VideoSchedulePublishNow } from '../endpoints/video/schedulePublishNow';
import { VideoReviewAppeal, VideoReviewResubmit } from '../endpoints/review/reviewOwner';

// Video comment endpoints
import { CommentCreate } from '../endpoints/video/commentCreate';
import { CommentUpdate } from '../endpoints/video/commentUpdate';
import { CommentDelete } from '../endpoints/video/commentDelete';
import { CommentList } from '../endpoints/video/commentList';
import { CommentRepliesList } from '../endpoints/video/commentRepliesList';
import { CommentApprove } from '../endpoints/video/commentApprove';
import { CommentHeart, CommentHold, CommentPin, CommentRestore } from '../endpoints/video/commentModeration';

// Video like/dislike endpoints
import { LikeCreate } from '../endpoints/video/videoLikeCreate';
import { LikeDelete } from '../endpoints/video/videoLikeDelete';
import { DislikeCreate } from '../endpoints/video/videoDislikeCreate';
import { DislikeDelete } from '../endpoints/video/videoDislikeDelete';

// Comment like/dislike endpoints
import { CommentLikeCreate } from '../endpoints/video/commentLikeCreate';
import { CommentLikeDelete } from '../endpoints/video/commentLikeDelete';
import { CommentDislikeCreate } from '../endpoints/video/commentDislikeCreate';
import { CommentDislikeDelete } from '../endpoints/video/commentDislikeDelete';

const app = new Hono();

export const videoRouter = fromHono(app);

// ==========================================
// VIDEO CRUD OPERATIONS
// ==========================================

// List videos (public)
videoRouter.get('/', VideosList);

// Search videos (public)
videoRouter.get('/search', VideoSearch);

// Get scheduled videos list (authenticated)
videoRouter.get('/scheduled', VideoScheduleList);

// Create video (authenticated)
videoRouter.post('/', VideoCreate);

// Caption title suggestions for editable videos
videoRouter.get('/:videoId/captions/title-suggestion', CaptionTitleStatus);
videoRouter.post('/:videoId/captions/title-suggestion', CaptionTitleSuggest);
videoRouter.put('/:videoId/captions/title-suggestion', CaptionTitleApply);
videoRouter.delete('/:videoId/captions/title-suggestion', CaptionTitleDismiss);

// AI category suggestions for the upload/edit forms (before /:id, which would match it)
videoRouter.post('/category-suggestions', CategorySuggestionRequest);
videoRouter.get('/category-suggestions', CategorySuggestionGet);

// Bulk edit and its undo (before the /:id routes)
videoRouter.patch('/bulk', VideoBulkUpdate);
videoRouter.post('/bulk/undo', VideoBulkUndo);
videoRouter.post('/bulk/caption-titles', BulkCaptionTitles);
videoRouter.post('/bulk/transcribe', BulkTranscribe);
videoRouter.post('/bulk/translate', BulkTranslate);

// Get single video (public)
videoRouter.get('/:id', VideoFetch);

// Update video (authenticated)
videoRouter.put('/:id', VideoUpdate);

// Delete video (authenticated)
videoRouter.delete('/:id', VideoDelete);

// Bulk delete videos (authenticated)
videoRouter.post('/bulk-delete', VideoBulkDelete);
videoRouter.post('/bulk-update', VideoBulkUpdate);
videoRouter.post('/bulk-schedule', VideoBulkSchedule);
videoRouter.post('/bulk-restore', VideoBulkRestore);
videoRouter.post('/bulk-purge', VideoBulkPurge);
// Creator trash, one video (lib/videoTrash.ts)
videoRouter.post('/:id/restore', VideoRestore);
videoRouter.delete('/:id/permanent', VideoPermanentDelete);

// Get video upload status (authenticated)
videoRouter.get('/:id/upload-status', VideoUploadStatus);

// Channels credited on the video (AUN-958)
videoRouter.get('/:id/collaborators', VideoCollaboratorsFetch);
videoRouter.put('/:id/collaborators', VideoCollaboratorsUpdate);

// Upload custom thumbnail (authenticated, owner only)
videoRouter.post('/:id/thumbnail', VideoThumbnailUpload);

// ==========================================
// VIDEO UPLOAD OPERATIONS
// ==========================================

// Upload video (authenticated)
videoRouter.post('/upload', VideoUpload);

// Initiate upload (authenticated)
videoRouter.post('/upload/initiate', UploadInitiateEndpoint);

// Complete upload (authenticated)
videoRouter.post('/upload/complete', UploadCompleteEndpoint);

// Upload from a link (agents and the CLI; wiki AUN-AGENTS §6.3)
videoRouter.post('/upload/pull', UploadPullEndpoint);

// Resume upload (authenticated)
videoRouter.get('/upload/resume/:videoId', UploadResumeEndpoint);

// Report an upload that cannot finish (authenticated): flags it for a re-upload
videoRouter.post('/upload/failed/:videoId', UploadFailedEndpoint);

// Batch upload initiate (authenticated)
videoRouter.post('/upload/batch/initiate', UploadBatchInitiateEndpoint);

// ==========================================
// VIDEO CHAPTERS
// ==========================================

// Get video chapters (public)
videoRouter.get('/:id/chapters', VideoChaptersGet);

// Update video chapters (authenticated)
videoRouter.put('/:id/chapters', VideoChaptersUpdate);

// ==========================================
// VIDEO SUBTITLES
// ==========================================

// List subtitle tracks (public)
videoRouter.get('/:videoId/subtitles', SubtitlesList);

// Get specific subtitle track (public)
videoRouter.get('/:videoId/subtitles/:language', SubtitlesGet);

// Download a subtitle track as a file, Quran text filled at download time (public)
videoRouter.get('/:videoId/subtitles/:language/download', SubtitlesDownload);

// Upload subtitle track (authenticated)
videoRouter.post('/:videoId/subtitles', SubtitlesUpload);

// Set default subtitle track (authenticated, owner only)
videoRouter.put('/:videoId/subtitles/:language/default', SubtitlesSetDefault);

// Delete subtitle track (authenticated)
videoRouter.delete('/:videoId/subtitles/:language', SubtitlesDelete);

// Imported captions that differ from the creator's track, waiting for a decision (owner or video.edit)
videoRouter.get('/:videoId/subtitles/:language/pending', SubtitlesPendingGet);
videoRouter.post('/:videoId/subtitles/:language/pending/accept', SubtitlesPendingAccept);
videoRouter.delete('/:videoId/subtitles/:language/pending', SubtitlesPendingDismiss);

// Caption drafts (AUN-CAPTIONS; owner or video.edit)
videoRouter.get('/:videoId/captions/drafts', CaptionDraftsList);
videoRouter.get('/:videoId/captions/drafts/:language', CaptionDraftGet);
videoRouter.put('/:videoId/captions/drafts/:language', CaptionDraftSave);
videoRouter.delete('/:videoId/captions/drafts/:language', CaptionDraftDelete);
videoRouter.post('/:videoId/captions/drafts/:language/publish', CaptionDraftPublish);
videoRouter.get('/:videoId/captions/drafts/:language/download', CaptionDraftDownload);
// Caption versions: every run and upload by its own id (owner or video.edit)
videoRouter.get('/:videoId/captions/versions', CaptionVersionsList);
videoRouter.get('/:videoId/captions/versions/:versionId', CaptionVersionGet);
videoRouter.put('/:videoId/captions/versions/:versionId', CaptionVersionSave);
videoRouter.delete('/:videoId/captions/versions/:versionId', CaptionVersionDelete);
videoRouter.post('/:videoId/captions/versions/:versionId/publish', CaptionVersionPublish);
videoRouter.post('/:videoId/captions/versions/:versionId/unpublish', CaptionVersionUnpublish);
videoRouter.get('/:videoId/captions/versions/:versionId/download', CaptionVersionDownload);
videoRouter.post('/:videoId/captions/drafts/:language/transcript', OnDeviceTranscriptSubmit);
videoRouter.post('/:videoId/renditions', RenditionsCreate);
videoRouter.put('/:videoId/renditions/:stagingId/files/:rung/:file', RenditionFilePut);
videoRouter.post('/:videoId/renditions/:stagingId/complete', RenditionsComplete);
videoRouter.delete('/:videoId/renditions/:stagingId', RenditionsCancel);
videoRouter.post('/:videoId/review/transcript/claim', ReviewTranscriptClaim);
// On-demand transcription jobs (AUN-CAPTIONS §5.1)
videoRouter.post('/:videoId/captions/jobs', CaptionJobCreate);
videoRouter.get('/:videoId/captions/jobs', CaptionJobsList);
videoRouter.post('/:videoId/captions/jobs/:jobId/cancel', CaptionJobCancel);
videoRouter.get('/:videoId/captions/minutes', CaptionMinutesGet);
videoRouter.post('/:videoId/captions/translations', CaptionTranslateCreate);
// Viewer-side translated title and description (AUN-CAPTIONS §5.9, O6: on, channel opt-out, admin pause)
videoRouter.get('/:videoId/translated-metadata', VideoTranslatedMetadataGet);

// Recitation references and human-supplied reciter metadata (E21.4a)
videoRouter.get('/:videoId/recitation', VideoRecitationGet);
videoRouter.put('/:videoId/recitation-metadata', VideoRecitationMetadataPut);

// Audio tracks (wiki AUN-MULTI-AUDIO; owner or video.edit). The chunk upload is a raw route (endpoints/audio/upload.ts)
videoRouter.get('/:videoId/audio-tracks', AudioTracksList);
videoRouter.post('/:videoId/audio-tracks', AudioTrackCreate);
videoRouter.post('/:videoId/audio-tracks/detect', AudioTracksDetect);
videoRouter.post('/:videoId/audio-tracks/:trackId/complete', AudioTrackComplete);
videoRouter.post('/:videoId/audio-tracks/:trackId/retry', AudioTrackRetry);
videoRouter.patch('/:videoId/audio-tracks/:trackId', AudioTrackUpdate);
videoRouter.delete('/:videoId/audio-tracks/:trackId', AudioTrackDelete);

// ==========================================
// VIDEO SCHEDULING
// ==========================================

// Create schedule (authenticated)
videoRouter.post('/:id/schedule', VideoScheduleCreate);

// Get schedule status (authenticated)
videoRouter.get('/:id/schedule', VideoScheduleFetch);

// Update schedule (authenticated)
videoRouter.patch('/:id/schedule', VideoScheduleUpdate);

// Delete schedule (authenticated)
videoRouter.delete('/:id/schedule', VideoScheduleDelete);

// Publish video immediately (authenticated)
videoRouter.post('/:id/publish-now', VideoSchedulePublishNow);
videoRouter.post('/:id/premiere', VideoPremiereCreate);
// Whether a video for kids is shown in the kids category, and asking for another look
videoRouter.get('/:id/kids-check', KidsCheckGet);
videoRouter.post('/:id/kids-check/ask', KidsCheckAsk);
// Pre-publication review: the creator's appeal and resubmit (docs/specs/VIDEO-REVIEW.md)
videoRouter.post('/:id/review/appeal', VideoReviewAppeal);
videoRouter.post('/:id/review/resubmit', VideoReviewResubmit);

// ==========================================
// VIDEO REACTIONS (LIKES/DISLIKES)
// ==========================================

// Like video (authenticated)
videoRouter.post('/:id/likes', LikeCreate);

// Remove like from video (authenticated)
videoRouter.delete('/:id/likes', LikeDelete);

// Dislike video (authenticated)
videoRouter.post('/:id/dislikes', DislikeCreate);

// Remove dislike from video (authenticated)
videoRouter.delete('/:id/dislikes', DislikeDelete);

// ==========================================
// VIDEO COMMENTS
// ==========================================

// List comments (public; reaction flags when authenticated)
videoRouter.get('/:id/comments', CommentList);

// Create comment or reply (authenticated; parentCommentId for replies)
videoRouter.post('/:id/comments', CommentCreate);

// List replies of a comment (public; one level deep)
videoRouter.get('/:id/comments/:cid/replies', CommentRepliesList);

// Approve a held comment (video owner)
videoRouter.post('/:id/comments/:cid/approve', CommentApprove);

// Channel moderation (comment.moderate; Studio Comments, #771)
videoRouter.post('/:id/comments/:cid/restore', CommentRestore);
videoRouter.post('/:id/comments/:cid/hold', CommentHold);
videoRouter.post('/:id/comments/:cid/pin', CommentPin);
videoRouter.post('/:id/comments/:cid/heart', CommentHeart);

// Update comment (authenticated)
videoRouter.put('/:id/comments/:cid', CommentUpdate);

// Delete comment (authenticated)
videoRouter.delete('/:id/comments/:cid', CommentDelete);

// Like comment (authenticated)
videoRouter.post('/:id/comments/:cid/likes', CommentLikeCreate);

// Remove like from comment (authenticated)
videoRouter.delete('/:id/comments/:cid/likes', CommentLikeDelete);

// Dislike comment (authenticated)
videoRouter.post('/:id/comments/:cid/dislikes', CommentDislikeCreate);

// Remove dislike from comment (authenticated)
videoRouter.delete('/:id/comments/:cid/dislikes', CommentDislikeDelete);

// ==========================================
// VIDEO ANALYTICS
// ==========================================

// Track video view (public - for analytics)
videoRouter.post('/:id/view', VideoView);
videoRouter.post('/:id/watch-time', VideoWatchTime);
// Playback quality per delivery source (Bunny / R2, epic #687)
videoRouter.post('/:id/qoe', VideoQoe);
// The player's fallback when the source the API chose fails: Bunny's URL, reason logged
videoRouter.get('/:id/playback', VideoPlayback);
// The same report with the failed request and the CDN's answer (the web's player; lib/media/playback-failures.ts)
videoRouter.post('/:id/playback', VideoPlaybackReport);
// The clear version, after the viewer used the switch on the video (docs/features/blur-women.md)
videoRouter.post('/:id/clear-playback', VideoClearPlayback);
// Listen mode audio-first HLS playback (Epic 14, E14-S3b)
videoRouter.get('/:id/audio', VideoAudio);
// Offline & Web plain progressive R2 MP4 download URL (Epic 14, E14-S3a)
videoRouter.post('/:id/downloads', VideoDownloadCreate);
// Signed MP4/HLS of a public video for other sites' players (the www timeline; lib/media/public-play.ts)
videoRouter.get('/:id/play', VideoPublicPlay);
// The MP4 behind X's twitter:player:stream, by redirect (lib/media/x-stream.ts)
videoRouter.get('/:id/x-stream', VideoXStream);
videoRouter.post('/:id/retention', VideoRetention);

// Export as default and named export
export default videoRouter;
