'use client';

import { CaptionTitleSuggestion } from '@/components/videoEdit/CaptionTitleSuggestion';
import { channelNameFields, fillTemplate, formatNumber, isolateText, UPLOAD_BATCH_FILES_CEILING as MAX_BATCH_FILES_CEILING } from '@al-ummah/shared-types';
import { HelpLink } from '@/components/help/HelpLink';
import { logger } from '@/lib/logger-client';
import React, { useState, useCallback, useRef, useMemo, useEffect } from "react";
import { VideoObject } from "@/interfaces";
import VideoUpload from "@/components/videoUpload";
import { BatchUploadQueue } from "@/components/videoUpload/BatchUploadQueue";
import { useParams, useSearchParams } from "next/navigation";
import NotFoundPage from "@/components/NotFoundPage";
import { AlertCircle, Upload, FileStack, ShieldAlert } from "lucide-react";
import { UploadModeTabs, UPLOAD_MODE_PANEL_ID, UPLOAD_MODE_TAB_ID, type UploadMode } from "@/components/videoUpload/UploadModeTabs";
import { VIDEO_PICKER_ACCEPT, isAcceptedVideoFile, videoFormatsText } from "@/lib/upload/video-formats";
import { useLanguage } from "@/hooks/useLanguage";
import { useLeaveGuard } from "@/hooks/useLeaveGuard";
import { useBatchUpload } from "@/hooks/useBatchUpload";
import { useBatchCategories } from "@/hooks/useBatchCategories";
import { CategorySelector } from "@/components/videoUpload/CategorySelector";
import { waitsForSuggestion } from "@/lib/category-suggestion/batch";
import type { UploadQueueItem, VideoCategory } from "@al-ummah/shared-types";
import { isFinishedRow } from "@/lib/upload/batch-selection";
import { channelUploadLimitsOf, checkFilesAgainstLimits, formatLengthLimit, formatSizeLimit, uploadLimitsOf } from "@/lib/upload/tier-limits";
import { UploadedThumbnailChoices } from '@/components/videoUpload/UploadedThumbnailChoices';
import { UploadProcessingCard } from "@/components/videoUpload/UploadProcessingCard";
import { useProcessingStatus } from "@/hooks/useProcessingStatus";
import { batchNotice } from "@/lib/upload/processing-status";
import { clearUploadResult, useUploadResult } from "@/lib/notifications/upload-results";
import { useActiveChannel } from "@/contexts/ActiveChannelContext";
import { useAuth } from "@/components/AuthProvider/authContext";
import { useMultiAccount } from "@/hooks/useMultiAccount";
import { needsCreatorTerms, useCreatorAccess } from "@/hooks/useCreatorAccess";
import { CreatorTermsDialog, CreatorTermsGate } from "@/components/legal/CreatorTermsGate";
import { useFeatures } from "@/hooks/useFeatures";
import { VideosPendingDeletionNotice } from "@/components/VideosNotices";
import { login } from "@/lib/actions";
import Link from '@/components/common/AppLink';
import { can } from "@al-ummah/shared-types";
import { useChannelPlaylists } from "@/hooks/useChannelPlaylists";
import { usePlaylistAdds } from "@/hooks/usePlaylistAdds";
import { useBatchPlaylists } from "@/hooks/useBatchPlaylists";
import { PlaylistPicker } from "@/components/videoUpload/PlaylistPicker";
import { PlaylistAddNotices } from "@/components/videoUpload/PlaylistAddNotices";
import { InviteNotice, type InviteResult } from "@/components/collaborations/InviteNotice";
import { BatchRowPlaylists } from "@/components/videoUpload/BatchRowPlaylists";
import { newBatchId, orderKeyFor } from "@/lib/upload/playlist-adds";
import { UploadChannelPicker } from "@/components/videoUpload/UploadChannelPicker";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  channelChangeState,
  channelDisplayName,
  initialUploadChannel,
  readRememberedUploadChannel,
  rememberUploadChannel,
  requeueableRows,
  roleOn,
  tierAllowedChannels,
  uploadEligibleChannels,
  type RememberedUploadChannel,
} from "@/lib/upload/upload-channel";
import { useBatchSetValues, useSetValuesSeed } from "@/components/videoUpload/useBatchSetValues";
import { parseFileSize, reuploadLookFor, reuploadSizeText, reuploadTitles } from "@/lib/upload/reupload-match";


const UploadPage: React.FC = () => {
  const { t, lang } = useLanguage();
  const params = useParams();
  const locale = params.locale as string;
  // Studio "Re-upload" on a video flagged needs_reupload: upload into that video
  const searchParams = useSearchParams();
  const resumeVideoId = searchParams?.get('resume') || undefined;
  const resumeTitle = searchParams?.get('title') || undefined;
  // The file it was first uploaded with and its size (lib/upload/reupload-match.ts): which file to look for
  const resumeFileName = searchParams?.get('file') || undefined;
  const resumeFileSize = parseFileSize(searchParams?.get('size'));
  const resumeTitleEn = searchParams?.get('titleEn') || undefined;
  const resumeTitleAr = searchParams?.get('titleAr') || undefined;
  // Each language's box gets the video's own title in that language; the page's language shows first
  const resumeTitles = useMemo(
    () => (resumeVideoId ? reuploadTitles({ title: resumeTitle, titleEn: resumeTitleEn, titleAr: resumeTitleAr }, lang) : null),
    [resumeVideoId, resumeTitle, resumeTitleEn, resumeTitleAr, lang],
  );
  const resumeShownTitle = resumeTitles ? resumeTitles[resumeTitles.shown] : resumeTitle;
  const resumeExpected = useMemo(
    () => (resumeVideoId
      ? { fileName: resumeFileName, fileSize: resumeFileSize, title: resumeShownTitle, titleLocalized: resumeTitles ? { en: resumeTitles.en, ar: resumeTitles.ar } : null }
      : undefined),
    [resumeVideoId, resumeFileName, resumeFileSize, resumeShownTitle, resumeTitles],
  );
  const resumeLookFor = resumeExpected ? reuploadLookFor(resumeExpected) : null;
  const { activeChannel } = useActiveChannel();
  const auth = useAuth();
  const creator = useCreatorAccess();
  const { user: sessionUser, loading: sessionLoading } = useMultiAccount();
  const userId = sessionUser?.id ?? auth?.user?.id;

  // Where the upload goes: the channel picker below is the one source of truth
  // (lib/upload/upload-channel.ts). It lists the channels the account may
  // upload to and starts on a ?channel= link, the last pick on this page, the
  // header's active channel or the session's, in that order. The API checks
  // the chosen channel (channelId header) against the channel's owner and
  // members, not against the session.
  // An owned channel uploads under the user's own tier, any other under its
  // owner's: channels whose tier doesn't allow it are left out (#759)
  const tierAccess = creator.status === 'ready' ? creator.access : null;
  const uploadChannels = useMemo(
    () => tierAllowedChannels(uploadEligibleChannels(sessionUser?.channels, userId), userId, tierAccess),
    [sessionUser?.channels, userId, tierAccess],
  );
  const navChannelId = activeChannel?.channelId ?? null;
  const sessionChannelId = sessionUser?.channel?.id ?? null;
  const deepLinkChannelId = searchParams?.get('channel') || null;
  // The remembered pick is read after mount (browser storage), per user
  const [remembered, setRemembered] = useState<{ userId: string; value: RememberedUploadChannel | null } | null>(null);
  useEffect(() => {
    if (!userId) return;
    setRemembered({ userId, value: readRememberedUploadChannel(userId) });
  }, [userId]);
  const rememberedReady = !!userId && remembered?.userId === userId;
  const [pickedChannelId, setPickedChannelId] = useState<string | null>(null);
  const defaultChannel = useMemo(() => initialUploadChannel({
    eligible: uploadChannels,
    deepLinkId: deepLinkChannelId,
    remembered: rememberedReady ? remembered?.value : null,
    navChannelId,
    sessionChannelId,
  }), [uploadChannels, deepLinkChannelId, rememberedReady, remembered, navChannelId, sessionChannelId]);
  const pickedStillEligible = !!pickedChannelId && uploadChannels.some((c) => c.id === pickedChannelId);
  const uploadChannelId = (rememberedReady ? (pickedStillEligible ? pickedChannelId : defaultChannel.id) : null) ?? '';
  // The tier's upload limits (#1429): the user's own on their channels; a channel they help run uploads
  // under its owner's tier (/api/me/creator channelUploadLimits; an older server: the server decides)
  const uploadLimits = useMemo(
    () => (tierAccess?.uploadChannelIds?.includes(uploadChannelId) ? channelUploadLimitsOf(tierAccess, uploadChannelId) : uploadLimitsOf(tierAccess)),
    [tierAccess, uploadChannelId],
  );
  const uploadChannel = uploadChannels.find((c) => c.id === uploadChannelId) ?? null;
  const uploadDestination = useMemo(
    () => (uploadChannel ? { id: uploadChannel.id, name: channelDisplayName(uploadChannel, lang), names: channelNameFields(uploadChannel), ...(uploadChannel.avatarUrl ? { avatarUrl: uploadChannel.avatarUrl } : {}) } : null),
    [uploadChannel, lang],
  );
  useEffect(() => {
    if (!uploadChannelId) return;
    logger.debug('[UploadPage] Upload channel', { channelId: uploadChannelId, source: pickedStillEligible ? 'picked' : defaultChannel.source, navChannelId, sessionChannelId });
  }, [uploadChannelId, pickedStillEligible, defaultChannel.source, navChannelId, sessionChannelId]);
  // Every channel the account holds is one whose role can't upload (a channel
  // moderator): say so instead of "create a channel". The API checks again.
  const blockedRole = uploadChannels.length === 0
    ? (sessionUser?.channels ?? []).map((c) => roleOn(c, userId)).find((role) => !!role && !can(role, 'video.upload'))
    : undefined;
  const roleCannotUpload = !!blockedRole;
  const uploadRole = blockedRole;

  const [uploadMode, setUploadMode] = useState<UploadMode>('single');
  const [uploadComplete, setUploadComplete] = useState(false);
  const [uploadedVideo, setUploadedVideo] = useState<VideoObject | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  // Once the upload form mounts, keep it mounted across focus refreshes or 403 terms_required so drafts stay intact
  const formMountedRef = useRef(false);
  const [termsModalDismissed, setTermsModalDismissed] = useState(false);
  const [termsReviewing, setTermsReviewing] = useState(false);
  // Counts acceptances here: what the Terms refused (the single upload, the batch's files) starts then
  const [termsAccepted, setTermsAccepted] = useState(0);
  const termsNeeded = needsCreatorTerms(creator);
  useEffect(() => {
    if (termsNeeded) return;
    setTermsModalDismissed(false);
    setTermsReviewing(false);
  }, [termsNeeded]);

  // A refusal for the Terms is not a failed upload: the page asks, again if it was dismissed before
  const showUploadError = (error: string) => {
    if (error !== t.creator.termsRequired) return setUploadError(error);
    setUploadError(null);
    setTermsModalDismissed(false);
  };

  const fileInputRef = useRef<HTMLInputElement>(null);
  // Batch category: a default for every video, each row can have its own
  const [batchCategory, setBatchCategory] = useState<VideoCategory | undefined>(undefined);
  const batchSharedMetadata = useMemo(() => ({ category: batchCategory }), [batchCategory]);

  // "Set values": values set for all files go in when each file's video is created
  const setValuesSeed = useSetValuesSeed();

  // Batch upload hook
  const {
    files,
    overallProgress,
    isUploading,
    isInitiating,
    addFiles,
    removeFile,
    startUpload,
    pauseUpload,
    resumeUpload,
    cancelUpload,
    retryUpload,
    pauseAll,
    resumeAll,
    cancelAll,
    addRefusedFiles,
    clearQueue,
    clearFinished,
    reorderQueue,
  } = useBatchUpload({
    channelId: uploadChannelId,
    sharedMetadata: batchSharedMetadata,
    initiateValuesFor: setValuesSeed.initiateValuesFor,
    onUploadComplete: (videoId) => {
      logger.debug('Video uploaded:', videoId);
    },
    onError: (error) => showUploadError(error),
    maxBatchFiles: uploadLimits.maxBatchFiles,
  });

  // Playlists: the channel's list (both modes), the adds this page asked for,
  // and the batch's choice (one for every video, each row can have its own)
  const channelPlaylists = useChannelPlaylists(uploadChannelId);
  const { queue: queuePlaylistAdds, notices: playlistNotices } = usePlaylistAdds(uploadChannelId);
  const batchPlaylists = useBatchPlaylists(files, isUploading, queuePlaylistAdds);
  const singlePlaylists = useMemo(() => ({
    list: channelPlaylists.playlists,
    loading: channelPlaylists.loading,
    failed: channelPlaylists.failed,
    create: channelPlaylists.create,
  }), [channelPlaylists.playlists, channelPlaylists.loading, channelPlaylists.failed, channelPlaylists.create]);
  const handleSingleVideoReady = useCallback((videoId: string, playlistIds: string[]) => {
    queuePlaylistAdds(videoId, playlistIds, orderKeyFor(newBatchId(), 0));
  }, [queuePlaylistAdds]);
  const renderRowPlaylists = (file: UploadQueueItem) => {
    if (!file.videoId || file.alreadyUploaded || file.status === 'cancelled') return null;
    return (
      <BatchRowPlaylists
        rowId={file.id}
        playlists={channelPlaylists.playlists}
        loading={channelPlaylists.loading}
        failed={channelPlaylists.failed}
        batch={batchPlaylists.batchPlaylists}
        override={batchPlaylists.overrides[file.id]}
        committed={batchPlaylists.committed[file.id]}
        onOverride={(ids) => batchPlaylists.setRowPlaylists(file.id, ids)}
        onCreate={channelPlaylists.create}
      />
    );
  };

  // Processing status of what this page uploaded: the single upload, and every
  // batch file whose bytes are uploaded
  const processingIds = useMemo(() => {
    const ids = files.flatMap((f) => (f.status === 'completed' && f.videoId ? [f.videoId] : []));
    if (uploadedVideo?.id) ids.push(uploadedVideo.id);
    return ids;
  }, [files, uploadedVideo?.id]);
  const { phases: processingPhases, forget: forgetProcessingPhase } = useProcessingStatus(processingIds, uploadChannelId, auth?.user?.id);
  // A result pushed with the uploader's notification (NotificationCenter) wins over the poll
  const singleResult = useUploadResult(uploadedVideo?.id);

  // Leaving while batch files still upload from this tab would pause them
  const notice = uploadMode === 'batch' ? batchNotice(files, processingPhases, isUploading) : null;
  const batchBytesInFlight = notice === 'keepOpen';
  // An in-app link would stop them: ask first (closing the tab is not intercepted)
  const leaveDialog = useLeaveGuard(batchBytesInFlight, t.confirmDialog.uploadLeaveBody);

  // Channel picker: what changing the destination means right now. Started
  // uploads are never moved (the picker is disabled); chosen files ask first.
  const [singleWork, setSingleWork] = useState({ hasFile: false, busy: false });
  const [singleFormKey, setSingleFormKey] = useState(0);
  const [inviteResult, setInviteResult] = useState<InviteResult | null>(null);
  const handleSingleWorkChange = useCallback((work: { hasFile: boolean; busy: boolean }) => {
    setSingleWork((prev) => (prev.hasFile === work.hasFile && prev.busy === work.busy ? prev : work));
  }, []);
  const changeState = channelChangeState({
    rows: files,
    singleHasFile: uploadMode === 'single' && singleWork.hasFile,
    singleBusy: uploadMode === 'single' && singleWork.busy,
    singleDone: uploadComplete,
  });
  // A re-upload goes into its own video, on that video's channel
  const pickerLocked = changeState === 'locked' || isUploading || isInitiating || !!resumeVideoId;
  const [pendingChannelId, setPendingChannelId] = useState<string | null>(null);
  const resetBatchPlaylists = batchPlaylists.reset;
  // Queued batch files waiting to be added again on the newly picked channel
  const [requeue, setRequeue] = useState<{ channelId: string; files: File[] } | null>(null);
  // Each batch pick and each channel change: a length probe that finishes after a newer one never adds its
  // files (they were checked against the old channel's limits)
  const batchPickRef = useRef(0);
  // Any channel change (picker, header switch) or mode switch also drops a probe in flight. Declared before the
  // requeue effect, so files requeued on the new channel are checked after this bump.
  useEffect(() => {
    batchPickRef.current++;
  }, [uploadChannelId, uploadMode]);

  const applyChannel = useCallback((channelId: string) => {
    batchPickRef.current++;
    logger.info('[UploadPage] Upload channel picked', { channelId, from: uploadChannelId });
    setPickedChannelId(channelId);
    rememberUploadChannel(userId, { channelId, navChannelId: navChannelId ?? sessionChannelId });
    // Playlists and categories belong to the old channel; finished rows stay on
    // it. Queued rows already have a placeholder video there: drop them and add
    // their files again once the new channel is in effect.
    setBatchCategory(undefined);
    resetBatchPlaylists();
    clearFinished();
    const queued = requeueableRows(files);
    for (const row of queued) removeFile(row.id);
    setRequeue(queued.length ? { channelId, files: queued.map((row) => row.file) } : null);
    setSingleFormKey((k) => k + 1);
    setSingleWork({ hasFile: false, busy: false });
    setUploadError(null);
    setUploadProgress(0);
    // A ?channel= link would otherwise win again on reload
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('channel')) {
        url.searchParams.set('channel', channelId);
        window.history.replaceState(window.history.state, '', url.toString());
      }
    }
  }, [uploadChannelId, userId, navChannelId, sessionChannelId, resetBatchPlaylists, clearFinished, files, removeFile]);

  const handleChannelPick = useCallback((channelId: string) => {
    if (pickerLocked || channelId === uploadChannelId) return;
    if (changeState === 'confirm') setPendingChannelId(channelId);
    else applyChannel(channelId);
  }, [pickerLocked, uploadChannelId, changeState, applyChannel]);

  // Switching channel in the header while nothing is chosen here follows it
  const lastNavRef = useRef(navChannelId ?? sessionChannelId);
  useEffect(() => {
    const nav = navChannelId ?? sessionChannelId;
    if (nav === lastNavRef.current) return;
    lastNavRef.current = nav;
    if (changeState === 'free') setPickedChannelId(null);
  }, [navChannelId, sessionChannelId, changeState]);

  const pendingChannel = pendingChannelId ? uploadChannels.find((c) => c.id === pendingChannelId) : undefined;
  const pendingChannelName = pendingChannel ? channelDisplayName(pendingChannel, lang) : '';

  // Hidden when off: AI category suggestions only while features.aiCategorySuggest is on
  const aiCategoryOn = useFeatures(uploadChannelId || null).features.aiCategorySuggest;
  const { rows: categoryRows, pick: pickRowCategory, setFor: setRowCategories } = useBatchCategories(files, batchCategory, uploadChannelId, aiCategoryOn);
  // {channel} in a title pattern: the upload's channel, per title language
  const uploadChannelName = useMemo(() => (uploadChannel ? {
    en: channelDisplayName(uploadChannel, 'en'),
    ar: channelDisplayName(uploadChannel, 'ar'),
  } : undefined), [uploadChannel]);
  const batchSetValues = useBatchSetValues({
    seed: setValuesSeed,
    files,
    channelId: uploadChannelId,
    channelName: uploadChannelName,
    playlists: singlePlaylists,
    batchPlaylists,
    setBatchCategory,
    setRowCategories,
    reorderQueue,
    disabled: isInitiating,
    onReviewTerms: termsNeeded ? () => setTermsReviewing(true) : undefined,
  });
  const renderRowCategory = (file: UploadQueueItem) => {
    const row = file.videoId ? categoryRows[file.videoId] : undefined;
    if (!file.videoId || !row) return null;
    const videoId = file.videoId;
    const saveText = row.save === 'saving' ? t.batch.categorySaving : row.save === 'saved' ? t.batch.categorySaved : row.save === 'failed' ? t.batch.categorySaveFailed : null;
    return (
      <>
        <CategorySelector
          id={`batch-category-${file.id}`}
          testId="batch-file-category-select"
          compact
          label={t.batch.videoCategory}
          value={row.category}
          onChange={(category) => pickRowCategory(videoId, category)}
          suggestion={row.suggestion}
          aiSelected={row.aiApplied}
          suggesting={aiCategoryOn && waitsForSuggestion(row) && !row.category}
          onConfirm={() => pickRowCategory(videoId, row.category)}
        />
        {saveText && (
          <p
            role="status"
            data-testid="batch-file-category-save"
            data-state={row.save}
            className={`mt-1 text-xs ${row.save === 'failed' ? 'text-[var(--fanous-color-error-text)]' : 'text-muted-foreground'}`}
          >
            {saveText}
          </p>
        )}
      </>
    );
  };

  const handleUploadComplete = (video: VideoObject) => {
    // A re-upload of a video this session already saw finish starts at "processing" again
    if (video.id) {
      clearUploadResult(video.id);
      forgetProcessingPhase(video.id);
    }
    setUploadedVideo(video);
    setUploadComplete(true);
    setUploadError(null);
  };

  const handleUploadProgress = (percentage: number) => {
    setUploadProgress(percentage);
    // Progress after a failure means the upload was retried/resumed
    if (percentage > 0) {
      setUploadError(null);
    }
  };

  const handleUploadError = (error: string) => {
    showUploadError(error);
    setUploadComplete(false);
  };

  const handleUploadAnother = () => {
    setUploadComplete(false);
    setUploadedVideo(null);
    setUploadError(null);
    setUploadProgress(0);
  };

  const handleModeChange = (mode: UploadMode) => {
    setUploadMode(mode);
    setSingleWork({ hasFile: false, busy: false });
    setUploadError(null);
    setUploadProgress(0);
    if (mode === 'batch') {
      clearQueue();
    }
  };

  const addBatchFiles = useCallback(async (selectedFiles: File[]) => {
    if (selectedFiles.length === 0) return;
    const pick = ++batchPickRef.current;
    // A new pick replaces the message of the previous one
    setUploadError(null);

    // Validate file count (one selection; the hook also keeps the unfinished
    // queue within the limit, finished rows never count)
    const MIN_FILES = 1;
    const MAX_FILES = uploadLimits.maxBatchFiles;

    if (selectedFiles.length < MIN_FILES) {
      setUploadError(t.batch.errors.tooFewFiles);
      return;
    }

    if (selectedFiles.length > MAX_FILES) {
      setUploadError(
        MAX_FILES < MAX_BATCH_FILES_CEILING
          ? fillTemplate(lang, t.creator.tooManyFiles, { max: MAX_FILES })
          : fillTemplate(lang, t.batch.errors.tooManyFiles, { count: selectedFiles.length })
      );
      return;
    }

    // Validate file types
    const invalidFiles = selectedFiles.filter(file => !isAcceptedVideoFile(file));
    if (invalidFiles.length > 0) {
      setUploadError(
        fillTemplate(lang, t.batch.errors.invalidFileType, { filename: isolateText(invalidFiles[0].name), formats: videoFormatsText(lang) })
      );
      return;
    }

    // The tier's largest file and longest video (#1429); lengths are read only while the tier limits them
    const overLimit = await checkFilesAgainstLimits(selectedFiles, uploadLimits, t, lang, isolateText);
    // A newer pick or another channel meanwhile: this pick is stale (checked against limits no longer in effect)
    if (pick !== batchPickRef.current) {
      logger.debug('[UploadPage] Dropped a batch pick checked before a newer pick or channel change', { count: selectedFiles.length });
      return;
    }
    if (overLimit.message) {
      setUploadError(overLimit.message);
      return;
    }

    // Add files to queue
    await addFiles(selectedFiles);
  }, [addFiles, t, lang, uploadLimits]);

  // Queued files re-added on the newly picked channel go through the same checks as a new pick: that
  // channel's file count, size and length limits, and its length probe (a stricter channel refuses them)
  useEffect(() => {
    if (!requeue || requeue.channelId !== uploadChannelId) return;
    setRequeue(null);
    logger.debug('[UploadPage] Re-adding queued files on the picked channel', { channelId: uploadChannelId, count: requeue.files.length });
    void addBatchFiles(requeue.files);
  }, [requeue, uploadChannelId, addBatchFiles]);

  const handleBatchFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(e.target.files || []);
    // Reset now, so picking the same files again (after an error, or to see
    // that they are already uploaded) still fires a change event
    e.target.value = '';
    await addBatchFiles(selectedFiles);
  }, [addBatchFiles]);

  // The drop area says "drag and drop": files dropped on it take the same checks as picked ones
  const handleBatchDragOver = useCallback((e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer.types ?? []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);
  const handleBatchDrop = useCallback(async (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer.types ?? []).includes('Files')) return;
    e.preventDefault();
    await addBatchFiles(Array.from(e.dataTransfer.files));
  }, [addBatchFiles]);

  // Signed-out visitors get a sign-in prompt instead of the channel error
  if (!auth?.user) {
    return (
      <main className="flex flex-col p-4 md:p-6 lg:p-8 w-full min-h-screen bg-gray-50 dark:bg-gray-900">
        <div
          className="max-w-2xl mx-auto w-full bg-white dark:bg-gray-800 rounded-lg shadow-lg p-8 md:p-12 text-center"
          data-testid="upload-sign-in"
        >
          <h1 className="text-2xl font-semibold text-gray-900 dark:text-white mb-2">{t.navigation.signIn}</h1>
          <p className="text-gray-600 dark:text-gray-400 mb-6">{t.upload.authRequired}</p>
          <button
            type="button"
            onClick={() => { void login(locale); }}
            className="px-6 py-3 rounded-lg bg-blue-600 text-white hover:bg-blue-700 font-medium"
          >
            {t.navigation.signIn}
          </button>
        </div>
      </main>
    );
  }

  // An admin deletion of their videos data is pending: nothing can be uploaded (or resumed) until it is restored
  if (creator.status === 'ready' && creator.access.pendingDeletion) {
    return (
      <main className="flex flex-col p-4 md:p-6 lg:p-8 w-full min-h-screen bg-background">
        <VideosPendingDeletionNotice page />
      </main>
    );
  }

  // Without uploads (no creator tier here) the page does not exist (hidden when off)
  // Hidden when off: the not-found page, rendered here (a client notFound() after hydration breaks Next's router)
  if (creator.status === 'ready' && !creator.access.canUpload) return <NotFoundPage />;

  // Play UGC / Store compliance: accept Terms of Service & Community Guidelines once per account before first upload.
  // Before the form mounts, show the full-page gate; once the form is mounted (e.g. a draft or stale tab when Terms
  // are turned on or bumped), keep the form mounted and open CreatorTermsDialog over it so no draft or files are lost.
  const canPromptTerms = termsNeeded && !isUploading && !singleWork.busy && !uploadComplete;
  if (canPromptTerms && !formMountedRef.current && files.length === 0) return <CreatorTermsGate />;

  // Wait for creator access and session channels before deciding whether Terms or channel creation is needed
  if (
    (creator.status === 'loading' && !formMountedRef.current && !isUploading && !singleWork.busy) ||
    (!uploadChannelId && (sessionLoading || (uploadChannels.length > 0 && !rememberedReady)))
  ) {
    return (
      <main className="flex flex-col p-4 md:p-6 lg:p-8 w-full min-h-screen bg-gray-50 dark:bg-gray-900">
        <div
          className="max-w-6xl mx-auto w-full h-64 rounded-lg bg-gray-200 dark:bg-gray-800 animate-pulse"
          role="status"
          aria-label={t.common.loading}
          data-testid="upload-loading"
        />
      </main>
    );
  }

  // Show 403 error if user has no channel (one whose role can't upload is below)
  if (!uploadChannelId && !roleCannotUpload) {
    return (
      <main className="flex flex-col p-4 md:p-6 lg:p-8 w-full min-h-screen bg-gray-50 dark:bg-gray-900">
        <div className="max-w-2xl mx-auto w-full">
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-8 md:p-12 text-center"
            data-testid="upload-channel-required"
          >
            <ShieldAlert size={64} className="mx-auto mb-6 text-red-500" />
            <h1 className="text-3xl font-bold text-gray-900 dark:text-white mb-4">
              {t.upload.channelRequiredTitle}
            </h1>
            <p className="text-lg text-gray-600 dark:text-gray-400 mb-8">
              {t.upload.channelRequiredMessage}
            </p>
            <p className="mb-8 -mt-4"><HelpLink topic="identity" section="create-a-channel" /></p>
            <div className="flex flex-col sm:flex-row gap-4 justify-center">
              <Link
                href={`/${locale}/profile/create`}
                data-testid="upload-create-channel"
                className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors font-medium"
              >
                {t.upload.createChannel}
              </Link>
              <Link
                href={`/${locale}`}
                className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-[var(--fanous-color-divider)] dark:bg-[var(--fanous-color-surface-raised)] text-[var(--fanous-color-text-primary)] rounded-lg hover:bg-[var(--fanous-color-divider)] dark:hover:bg-[var(--fanous-color-outline)] transition-colors font-medium"
              >
                {t.upload.goHome}
              </Link>
            </div>
          </div>
        </div>
      </main>
    );
  }

  // Every channel the user holds is one they manage with a role that can't upload
  if (roleCannotUpload) {
    return (
      <main className="flex flex-col p-4 md:p-6 lg:p-8 w-full min-h-screen">
        <div className="max-w-2xl mx-auto w-full">
          <div className="c p-8 md:p-12 text-center" data-testid="upload-role-forbidden" data-role={uploadRole}>
            <ShieldAlert size={64} className="mx-auto mb-6 text-[var(--fanous-color-primary)]" aria-hidden="true" />
            <h1 className="text-2xl font-bold text-[var(--fanous-color-text-primary)] mb-4">{t.channelRoles.cannotUpload}</h1>
            <p className="text-[var(--fanous-color-text-secondary)] dark:text-[var(--fanous-color-text-muted)] mb-8">{t.channelRoles.cannotUploadHint}</p>
            <Link
              href={`/${locale}`}
              className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-[var(--fanous-color-divider)] dark:bg-[var(--fanous-color-surface-raised)] text-[var(--fanous-color-text-primary)] rounded-lg hover:bg-[var(--fanous-color-divider)] dark:hover:bg-[var(--fanous-color-outline)] transition-colors font-medium"
            >
              {t.upload.goHome}
            </Link>
          </div>
        </div>
      </main>
    );
  }

  formMountedRef.current = true;
  // Asked by itself when nothing is uploading; during uploads the banner offers it
  const termsDialogOpen = termsNeeded && (termsReviewing || (canPromptTerms && !termsModalDismissed));

  return (
    <main className="flex flex-col p-4 md:p-6 lg:p-8 w-full min-h-screen bg-gray-50 dark:bg-gray-900">
      <div className="max-w-6xl mx-auto w-full">
        {/* Header */}
        <div className="mb-6 md:mb-8">
          <h1 className="text-2xl md:text-3xl font-bold text-gray-900 dark:text-white mb-2">
            {t.upload.uploadTitle}
          </h1>
          <p className="text-sm md:text-base text-gray-600 dark:text-gray-400">
            {t.upload.shareWithCommunity || `Share your content with the ${t.common.appName} community`}
          </p>
        </div>

        {/* Where the video goes: before any file is chosen, in both modes */}
        {termsNeeded && !termsDialogOpen && (
          <div
            role="status"
            data-testid="upload-terms-banner"
            className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--fanous-color-accent)] bg-[var(--fanous-color-surface)] p-4 text-sm text-[var(--fanous-color-text-primary)]"
          >
            <p className="flex-1">{t.creator.termsRequired}</p>
            <button
              type="button"
              data-testid="upload-terms-reopen"
              onClick={() => setTermsReviewing(true)}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              {t.upload.termsGateReviewAction}
            </button>
          </div>
        )}
        <UploadChannelPicker
          channels={uploadChannels}
          value={uploadChannelId}
          onChange={handleChannelPick}
          userId={userId}
          disabled={pickerLocked}
        />

        {resumeVideoId && !uploadComplete && (
          <div
            className="mb-6 rounded-lg border border-primary/50 bg-primary/10 p-4 text-foreground"
            data-testid="upload-reupload-banner"
            data-video-id={resumeVideoId}
          >
            <p className="font-medium">{resumeShownTitle ? `${t.upload.reupload}: ${resumeShownTitle}` : t.upload.reupload}</p>
            <p className="text-sm mt-1 text-muted-foreground">{t.upload.reuploadBanner}</p>
            {resumeLookFor && (
              <p className="text-sm mt-2 font-medium break-words" data-testid="upload-reupload-look-for" data-kind={resumeLookFor.kind}>
                {(resumeLookFor.kind === 'file' ? t.upload.reuploadLookFor : t.upload.reuploadLookForTitle)
                  .split('{name}')
                  .flatMap((part, i) => (i === 0 ? [part] : [<bdi key={i} dir="auto" className={resumeLookFor.kind === 'file' ? 'inline-block max-w-full break-all align-bottom font-semibold' : 'font-semibold'}>{resumeLookFor.text}</bdi>, part]))}
                {resumeFileSize ? (
                  <span className="block text-muted-foreground font-normal" data-testid="upload-reupload-look-for-size">
                    {t.upload.reuploadLookForSize.replace('{size}', reuploadSizeText(lang, resumeFileSize))}
                  </span>
                ) : null}
              </p>
            )}
          </div>
        )}

        {/* Upload mode tabs: the panel below belongs to the selected tab (a re-upload is one file into one video) */}
        {!uploadComplete && !resumeVideoId && (
          <UploadModeTabs
            mode={uploadMode}
            onChange={handleModeChange}
            labels={{
              group: t.upload.modeTabsLabel,
              single: t.upload.modeSingle,
              singleHint: t.upload.modeSingleHint,
              batch: t.upload.modeBatch,
              batchHint: t.upload.modeBatchHint,
              separator: locale === 'ar' ? '، ' : ', ',
            }}
          />
        )}

        {/* Playlist adds being retried, or that will not happen (never the raw error) */}
        <PlaylistAddNotices notices={playlistNotices} playlists={channelPlaylists.playlists} />
        <InviteNotice result={inviteResult} />

        {/* Upload complete: the video now processes on the server */}
        {uploadComplete && uploadedVideo && (
          <>
            <UploadProcessingCard
              videoId={uploadedVideo.id}
              title={uploadedVideo.title}
              phase={singleResult ?? processingPhases[uploadedVideo.id] ?? 'processing'}
              onUploadAnother={handleUploadAnother}
            />
            <CaptionTitleSuggestion videoId={uploadedVideo.id} title={uploadedVideo.title}
              localized={uploadedVideo.titleLocalized} saveOnAccept
              onAccept={(titles) => setUploadedVideo((current) => current?.id === uploadedVideo.id
                ? { ...current, title: titles.en, titleLocalized: { ...titles } }
                : current)} />
            {uploadedVideo.channelId && <UploadedThumbnailChoices
              key={uploadedVideo.id}
              videoId={uploadedVideo.id}
              channelId={uploadedVideo.channelId}
              phase={singleResult ?? processingPhases[uploadedVideo.id] ?? 'processing'}
            />}
          </>
        )}

        {!uploadComplete && (
        <div
          role="tabpanel"
          id={UPLOAD_MODE_PANEL_ID[uploadMode]}
          aria-labelledby={`${UPLOAD_MODE_TAB_ID[uploadMode]}-label`}
          className="upload-mode-panel"
          data-testid="upload-mode-panel"
        >
        {/* Upload Error State */}
        {uploadError && (
          <div
            className="mb-8 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4 md:p-6"
            role="alert"
            data-testid="upload-page-error"
          >
            <div className="flex items-start">
              <AlertCircle className="h-6 w-6 text-red-500 mt-1 me-3 flex-shrink-0" />
              <div className="flex-1">
                <h3 className="text-base md:text-lg font-medium text-red-800 dark:text-red-200 mb-2">
                  {t.upload.uploadFailed}
                </h3>
                <p className="text-sm md:text-base text-red-700 dark:text-red-300 mb-4">
                  {uploadError}
                </p>
                <button
                  type="button"
                  data-testid="upload-page-error-dismiss"
                  onClick={() => setUploadError(null)}
                  className="bg-red-600 text-white px-4 py-2 rounded-md hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-red-500 font-medium text-sm"
                >
                  {t.common.retry || 'Try Again'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Single Upload Mode */}
        {uploadMode === 'single' && (
          <>
            {/* Upload Progress */}
            {uploadProgress > 0 && uploadProgress < 100 && !uploadError && (
              <div
                className="mb-8 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4 md:p-6"
                data-testid="upload-page-progress"
              >
                <div className="flex items-start">
                  <Upload className="h-6 w-6 text-blue-500 mt-1 me-3 flex-shrink-0" />
                  <div className="flex-1">
                    <h3 className="text-base md:text-lg font-medium text-blue-800 dark:text-blue-200 mb-2">
                      {t.upload.uploading}
                    </h3>
                    <p className="text-sm md:text-base text-blue-700 dark:text-blue-300 mb-4">
                      {t.uploadStatus.uploadingKeepOpen}
                    </p>
                    <div className="w-full bg-blue-200 dark:bg-blue-800 rounded-full h-2">
                      <div
                        className="bg-blue-600 h-2 rounded-full transition-all duration-300"
                        style={{ width: `${uploadProgress}%` }}
                      ></div>
                    </div>
                    <p className="text-sm text-blue-600 dark:text-blue-400 mt-2">
                      {formatNumber(lang, Math.round(uploadProgress))}{t.upload.percentComplete || '% complete'}
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* Upload Component */}
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-4 md:p-6">
              <VideoUpload
                key={`${uploadChannelId}:${singleFormKey}`}
                channel={uploadDestination}
                onWorkChange={handleSingleWorkChange}
                onUploadComplete={handleUploadComplete}
                onProgress={handleUploadProgress}
                onError={handleUploadError}
                className="w-full"
                uploadLimits={uploadLimits}
                maxCollaborators={tierAccess?.maxCollaborators}
                resumeVideoId={resumeVideoId}
                resumeTitle={resumeShownTitle}
                resumeTitles={resumeTitles}
                resumeExpected={resumeExpected}
                playlists={singlePlaylists}
                onVideoReady={handleSingleVideoReady}
                onCollaborators={(videoId, channelId, outcome) => setInviteResult({ videoId, channelId, outcome })}
                termsAccepted={termsAccepted}
                termsNotice={termsNeeded && !termsDialogOpen && (
                  <div role="alert" className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-[var(--fanous-color-error-text)]" data-testid="upload-terms-notice">
                    <span>{t.creator.termsRequired}</span>
                    <button type="button" onClick={() => setTermsReviewing(true)} className="font-medium text-[var(--fanous-color-accent)] underline" data-testid="upload-review-terms">
                      {t.upload.termsGateReviewAction}
                    </button>
                  </div>
                )}
              />
            </div>
          </>
        )}

        {/* Batch Upload Mode */}
        {uploadMode === 'batch' && (
          <>
            {/* Kept mounted outside the drop area so "Add Videos" can open it once the queue has files */}
            <input
              ref={fileInputRef}
              type="file"
              accept={VIDEO_PICKER_ACCEPT}
              multiple
              onChange={handleBatchFileSelect}
              className="hidden"
              aria-label={t.upload.batchFileInput}
              data-testid="batch-file-input"
            />

            {/* Settings for the whole batch */}
            <section className="mb-6 rounded-lg border border-border bg-background p-4" aria-labelledby="batch-settings-title" data-testid="batch-settings">
              <h2 id="batch-settings-title" className="mb-3 text-sm font-semibold text-foreground">{t.batch.batchSettings}</h2>
              <div className="grid max-w-3xl gap-4 md:grid-cols-2">
                <div>
                <CategorySelector
                  id="batch-category-default"
                  testId="batch-category-default"
                  label={t.batch.categoryForAll}
                  hint={aiCategoryOn ? `${t.batch.categoryForAllHint} ${t.batch.categoryForAllAiHint}` : t.batch.categoryForAllHint}
                  value={batchCategory}
                  onChange={setBatchCategory}
                  disabled={isInitiating}
                />
                </div>
                <PlaylistPicker
                  id="batch-playlists-default"
                  testId="batch-playlists-default"
                  label={t.playlist.upload.batchLabel}
                  hint={t.playlist.upload.batchHint}
                  playlists={channelPlaylists.playlists}
                  loading={channelPlaylists.loading}
                  failed={channelPlaylists.failed}
                  selected={batchPlaylists.batchPlaylists}
                  onChange={batchPlaylists.setBatchPlaylists}
                  onCreate={channelPlaylists.create}
                  disabled={isInitiating}
                />
              </div>
              {/* Titles, description and the rest for all files, including files picked later */}
              <button type="button" className="b b-secondary b-sm mt-4" onClick={batchSetValues.openPanel} disabled={isInitiating} data-testid="batch-settings-set-values">
                {t.bulkEdit.setValues}
              </button>
            </section>

            {/* File Selection Area */}
            {files.length === 0 && !isInitiating && (
              <div className="mb-6">
                <div
                  className="
                    border-2 border-dashed
                    border-gray-300 dark:border-gray-600
                    rounded-lg
                    p-8 md:p-12
                    text-center
                    cursor-pointer
                    hover:border-blue-500 dark:hover:border-blue-400
                    transition-colors
                    relative
                  "
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={handleBatchDragOver}
                  onDrop={handleBatchDrop}
                  data-testid="batch-dropzone"
                >
                  <FileStack size={48} className="mx-auto mb-4 text-gray-400 dark:text-gray-500" />
                  <h3 className="text-base md:text-lg font-medium text-gray-900 dark:text-white mb-2">
                    {t.batch.dragDropMultiple}
                  </h3>
                  <p className="text-sm text-gray-600 dark:text-gray-400 mb-2">
                    {t.batch.clickToBrowse}
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {fillTemplate(lang, t.batch.fileLimit, { formats: videoFormatsText(lang) })}
                  </p>
                </div>
              </div>
            )}

            {/* Batch Upload Queue */}
            {(files.length > 0 || isInitiating) && (
              <div className="mb-6" data-testid="batch-queue-container" data-initiating={isInitiating ? 'true' : 'false'}>
                <BatchUploadQueue
                  files={files}
                  overallProgress={overallProgress}
                  isUploading={isUploading}
                  processingPhases={processingPhases}
                  notice={notice}
                  onPauseAll={pauseAll}
                  onResumeAll={resumeAll}
                  onCancelAll={cancelAll}
                  onRemoveFile={removeFile}
                  onPauseFile={pauseUpload}
                  onResumeFile={resumeUpload}
                  onCancelFile={cancelUpload}
                  onRetryFile={retryUpload}
                  renderCategory={renderRowCategory}
                  renderPlaylists={renderRowPlaylists}
                  renderSelect={batchSetValues.renderSelect}
                  renderTitles={batchSetValues.renderTitles}
                  titleOf={batchSetValues.titleOf}
                  toolbar={batchSetValues.toolbar}
                />
              </div>
            )}

            {/* Batch Upload Actions */}
            {files.length > 0 && !isUploading && (
              <div className="flex flex-col sm:flex-row gap-3 mb-6">
                <button
                  type="button"
                  data-testid="batch-start"
                  onClick={startUpload}
                  disabled={isInitiating || !files.some(f => f.status === 'pending')}
                  className="
                    flex-1
                    bg-blue-600 text-white
                    px-4 py-3
                    rounded-md
                    hover:bg-blue-700
                    aun-disabled-primary disabled:cursor-not-allowed
                    focus:outline-none focus:ring-2 focus:ring-blue-500
                    font-medium
                    text-sm md:text-base
                  "
                >
                  {t.batch.startUploads}
                </button>
                <button
                  type="button"
                  data-testid="batch-add-videos"
                  onClick={() => fileInputRef.current?.click()}
                  className="
                    flex-1
                    bg-white dark:bg-gray-700
                    text-gray-700 dark:text-gray-300
                    border border-gray-300 dark:border-gray-600
                    px-4 py-3
                    rounded-md
                    hover:bg-gray-50 dark:hover:bg-gray-600
                    focus:outline-none focus:ring-2 focus:ring-gray-500
                    font-medium
                    text-sm md:text-base
                  "
                >
                  {t.batch.addVideos}
                </button>
                {files.some(isFinishedRow) && (
                  <button
                    type="button"
                    data-testid="batch-clear-finished"
                    onClick={clearFinished}
                    disabled={isInitiating}
                    className="flex-1 bg-background text-foreground border border-border px-4 py-3 rounded-md hover:bg-muted aun-disabled-secondary disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-ring font-medium text-sm md:text-base"
                  >
                    {t.batch.clearFinished}
                  </button>
                )}
              </div>
            )}
          </>
        )}

        </div>
        )}

        {/* Upload guidelines, for choosing a file. Once there is one, the form's Upload button is the last thing on the page */}
        {!uploadComplete && !(uploadMode === 'single' ? singleWork.hasFile : files.length > 0) && (
          <div className="mt-8 bg-gray-100 dark:bg-gray-800 rounded-lg p-4 md:p-6">
            <h3 className="text-base md:text-lg font-medium text-gray-900 dark:text-white mb-4">
              {t.upload.guidelines || 'Upload guidelines'}
            </h3>
            <ul className="space-y-2 text-xs md:text-sm text-gray-600 dark:text-gray-400">
              <li className="flex items-start">
                <span className="inline-block w-2 h-2 bg-blue-500 rounded-full mt-2 me-3 flex-shrink-0"></span>
                <span>
                  {t.upload.guidelineIslamicValues || 'Ensure your content aligns with Islamic values and community guidelines'}{' '}
                  <Link href={`/${lang}/community-guidelines`} className="text-blue-700 underline dark:text-blue-400" data-testid="upload-guidelines-link">
                    {t.communityGuidelines.navLabel}
                  </Link>
                </span>
              </li>
              <li className="flex items-start">
                <span className="inline-block w-2 h-2 bg-blue-500 rounded-full mt-2 me-3 flex-shrink-0"></span>
                <span data-testid="upload-guideline-formats">{fillTemplate(lang, t.upload.guidelineFormats, { formats: videoFormatsText(lang) })}</span>
              </li>
              <li className="flex items-start">
                <span className="inline-block w-2 h-2 bg-blue-500 rounded-full mt-2 me-3 flex-shrink-0"></span>
                <span data-testid="upload-guideline-size">
                  {uploadLimits.maxFileBytes !== null
                    ? fillTemplate(lang, t.upload.guidelineFileLimit, { size: formatSizeLimit(t, uploadLimits.maxFileBytes, lang) })
                    : t.upload.guidelineMaxSize}
                </span>
              </li>
              {uploadLimits.maxDurationSeconds !== null && (
                <li className="flex items-start">
                  <span className="inline-block w-2 h-2 bg-primary rounded-full mt-2 me-3 flex-shrink-0"></span>
                  <span data-testid="upload-guideline-length">{fillTemplate(lang, t.upload.guidelineLengthLimit, { duration: formatLengthLimit(t, uploadLimits.maxDurationSeconds, lang) })}</span>
                </li>
              )}
              <li className="flex items-start">
                <span className="inline-block w-2 h-2 bg-blue-500 rounded-full mt-2 me-3 flex-shrink-0"></span>
                <span>{t.upload.guidelineProcessing || 'Processing may take several minutes after upload'}</span>
              </li>
              {uploadMode === 'batch' && (
                <li className="flex items-start">
                  <span className="inline-block w-2 h-2 bg-blue-500 rounded-full mt-2 me-3 flex-shrink-0"></span>
                  <span>{t.upload.batchGuideline}</span>
                </li>
              )}
            </ul>
          </div>
        )}
      </div>
      {leaveDialog}
      <ConfirmDialog
        open={!!pendingChannelId}
        onResult={(confirmed) => {
          const next = pendingChannelId;
          setPendingChannelId(null);
          if (confirmed && next && !pickerLocked) applyChannel(next);
        }}
        title={t.upload.channelSwitchTitle.replace('{name}', pendingChannelName)}
        description={(uploadMode === 'single' ? t.upload.channelSwitchBodySingle : t.upload.channelSwitchBodyBatch).replace('{name}', pendingChannelName)}
        confirmLabel={t.upload.channelSwitchConfirm}
        danger={false}
        testId="upload-channel-switch"
      />
      {!uploadComplete && batchSetValues.panel}
      <CreatorTermsDialog
        open={termsDialogOpen}
        onOpenChange={(open) => {
          if (open) return;
          setTermsReviewing(false);
          setTermsModalDismissed(true);
        }}
        onAccepted={() => {
          setUploadError(null);
          setTermsAccepted((n) => n + 1);
          void addRefusedFiles();
        }}
      />
    </main>
  );
};

export default UploadPage;
