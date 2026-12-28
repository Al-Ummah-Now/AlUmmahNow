'use client';
import { DEFAULT_MAX_COLLABORATORS, fillTemplate, formatBytes, formatPercent, isolateText, tagFieldTranslations, type ChannelNameFields, type TierUploadLimits } from '@al-ummah/shared-types';
import { hasAnyLanguage, primaryText } from '@/lib/localized-input';
import { logger } from '@/lib/logger-client';
import { withoutErrorForwarding } from '@/lib/errors/reporter';
import { reportUploadError, uploadErrorMessage, type UploadStep } from '@/lib/upload/report-upload-error';
import React, { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { ResilientUpload, grantedUploadUrl, reportUploadFailure, requestUploadResume, tusEndpointFor, type ReauthoriseResult } from "@/lib/upload/resilient-tus";
import { findRememberedUpload, forgetUpload, rememberUpload } from "@/lib/upload/resume-store";
import { tryFileFingerprint } from "@/lib/upload/fingerprint";
import { checkPickedFile } from "@/lib/upload/picked-file";
import { CaptionTitleSuggestion } from '@/components/videoEdit/CaptionTitleSuggestion';
import { AlreadyUploadedPanel } from "./AlreadyUploadedPanel";
import { fetchClientAuthToken, getClientAuthHeaders } from "@/lib/auth/client-token";
import { VideoObject } from "@/interfaces";
import { useAuth } from "@/components/AuthProvider/authContext";
import { VIDEO_UPLOAD_ERRORS } from "@/lib/constants/uploadConfig";
import { checkFilesAgainstLimits, measuredSeconds, NO_UPLOAD_LIMITS } from "@/lib/upload/tier-limits";
import { VIDEO_PICKER_ACCEPT, isAcceptedVideoFile, videoFormatsText, videoMimeTypeOf } from "@/lib/upload/video-formats";
import { Upload, X, AlertCircle, Pause, Play, RotateCcw } from "lucide-react";
import { initiateVideoUpload, completeVideoUpload, scheduleUploadedVideo } from "@/lib/api/upload-client";
import { creatorRefusalMessage } from "@/lib/upload/friendly-error";
import { markCreatorTermsRequired, refreshCreatorAccess } from "@/hooks/useCreatorAccess";
import { useHoldReloadWhile } from "@/lib/version-skew/VersionSkewProvider";
import { VideoFormatChoice, type VideoFormatChoiceValue } from "@/components/videoFormat/VideoFormatChoice";
import { useLanguage } from "@/hooks/useLanguage";
import { getTranslations } from "@/lib/i18n";
import { BilingualPair } from "@/components/bulkEdit/BilingualPair";
import { hintClass, inputClass } from "@/components/bulkEdit/RenameFields";
import { useLeaveGuard } from "@/hooks/useLeaveGuard";
import { UploadButton } from "@/components/UploadButton";
import { ThumbnailUploadSection, ThumbnailData } from "./ThumbnailUploadSection";
import { CategorySelector } from "./CategorySelector";
import { TagField } from "@/components/tags/TagField";
import { commitTags, tagProblem, type TagFieldValue } from "@/lib/tags/field";
import { TemplateSelector } from "./TemplateSelector";
import { ScheduleDateTimeSelector, ScheduleData } from "./ScheduleDateTimeSelector";
import { PlaylistPicker } from "./PlaylistPicker";
import { CollaboratorsField } from "@/components/collaborations/CollaboratorsField";
import type { CollaboratorRow } from "@/lib/collaborations/field";
import { inviteCollaborators, type InviteOutcome } from "@/lib/collaborations/api";
import type { PlaylistWithVideos } from "@/lib/api/playlists";
import type { NewPlaylistInput } from "@/lib/api/upload-playlists-client";
import { applySuggestion, formText, isKnownCategory, newDraftKey, pickCategory, type CategoryFormState } from "@/lib/category-suggestion/form";
import { useCategorySuggestion } from "@/hooks/useCategorySuggestion";
import { useFeatures } from "@/hooks/useFeatures";
import type { ProcessedMetadata } from "@/lib/upload/template-variables";
import { getApiUrl } from "@/lib/runtime-config";
import { formatPlayerTime } from '@/lib/video/player-time';
import { checkReuploadFile, reuploadLookFor, type ReuploadExpected, type ReuploadTitles } from '@/lib/upload/reupload-match';


interface VideoUploadProps {
  onUploadComplete: (video: VideoObject) => void;
  onProgress: (percentage: number) => void;
  onError: (error: string) => void;
  className?: string;
  /**
   * Re-upload into this existing video (studio "Re-upload" on a video flagged
   * needs_reupload) instead of creating a new one. Never falls back to a new video.
   */
  resumeVideoId?: string;
  /** Title of that video, prefilled (its metadata is kept as it is). */
  resumeTitle?: string;
  /** That video's original file name and size: the picked file is checked against them (a warning, never a block) */
  resumeExpected?: ReuploadExpected;
  /** A re-upload's title in each language (lib/upload/reupload-match.ts) */
  resumeTitles?: ReuploadTitles | null;
  /** The channel's playlists (the page loads them once for both upload modes); no picker without them */
  playlists?: {
    list: PlaylistWithVideos[];
    loading: boolean;
    failed: boolean;
    create: (input: NewPlaylistInput) => Promise<PlaylistWithVideos | null>;
  };
  /** The video record exists (initiate answered): the page queues its playlist adds */
  onVideoReady?: (videoId: string, playlistIds: string[]) => void;
  /** The channels chosen as collaborators were invited, or not all of them could be */
  onCollaborators?: (videoId: string, channelId: string, outcome: InviteOutcome) => void;
  /**
   * The channel the video goes to: the upload page's channel picker (the one
   * source of truth). The page remounts this form when it changes.
   */
  channel: UploadDestination | null;
  /** Whether a file is chosen and whether its upload has started, for the page's channel picker */
  onWorkChange?: (work: { hasFile: boolean; busy: boolean }) => void;
  /** How often the creator Terms were accepted on the page: an upload they refused starts then. */
  termsAccepted?: number;
  /** Said above the buttons: the creator Terms are not accepted. */
  termsNotice?: React.ReactNode;
  /** The account tier's upload limits (#1429): largest file and longest video; none when not given */
  uploadLimits?: TierUploadLimits;
  /** Collaborators one video can have now (the admin setting) */
  maxCollaborators?: number;
}

export interface UploadDestination {
  id: string;
  /** Its name in the page language */
  name: string;
  /** Its default name and its names per language, for text in either language (upload templates) */
  names?: ChannelNameFields;
  avatarUrl?: string;
}

interface VideoMetadata {
  title: string;
  titleEn: string;
  titleAr: string;
  description?: string;
  descriptionEn?: string;
  descriptionAr?: string;
  tags?: string[];
  isPublic: boolean;
  /** Unlisted when not public: anyone with the link can watch, never listed (D-SEO-5) */
  isUnlisted?: boolean;
  /** Upload as Short / as video; 'auto' detects it from length and shape */
  format: VideoFormatChoiceValue;
}

type UploadState = 'idle' | 'uploading' | 'paused' | 'processing' | 'complete' | 'error';

interface UploadProgress {
  percentage: number;
  state: UploadState;
  error?: string;
  speed?: number; // bytes per second
  bytesUploaded?: number;
  bytesTotal?: number;
  timeRemaining?: number; // seconds
  reconnecting?: boolean; // retrying a transient failure; progress is kept
}

const VideoUpload: React.FC<VideoUploadProps> = ({
  onUploadComplete,
  onProgress,
  onError,
  className = "",
  resumeVideoId,
  resumeTitle,
  resumeExpected,
  resumeTitles,
  playlists,
  onVideoReady,
  onCollaborators,
  channel,
  onWorkChange,
  termsAccepted = 0,
  termsNotice,
  uploadLimits = NO_UPLOAD_LIMITS,
  maxCollaborators = DEFAULT_MAX_COLLABORATORS,
}) => {
  const { t, lang } = useLanguage();

  const [isDragOver, setIsDragOver] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [metadata, setMetadata] = useState<VideoMetadata>({
    title: '',
    titleEn: '',
    titleAr: '',
    description: '',
    descriptionEn: '',
    descriptionAr: '',
    tags: [],
    isPublic: true,
    format: 'auto',
  });
  // Text in the tag box that is not a tag yet
  const [tagDraft, setTagDraft] = useState('');
  const setTags = (next: TagFieldValue) => {
    setMetadata((prev) => ({ ...prev, tags: next.tags }));
    setTagDraft(next.draft);
  };
  const [saveAsDraft, setSaveAsDraft] = useState(false);
  const [showMetadataForm, setShowMetadataForm] = useState(false);
  // The picked file was already uploaded from this browser (finished): shown instead of the form,
  // with a link to it; a second video only when the user asks for one ("Upload again as a new video")
  const [alreadyUploaded, setAlreadyUploaded] = useState<{ videoId: string } | null>(null);
  const uploadAgainRef = useRef(false);
  // The file the pick-time check belongs to (a later pick makes its answer stale)
  const pickedFileRef = useRef<File | null>(null);
  // The latest file pick (handleFileSelection): an older pick still being measured never replaces it
  const selectionRef = useRef(0);
  const [selectedThumbnail, setSelectedThumbnail] = useState<ThumbnailData | null>(null);
  const [scheduleData, setScheduleData] = useState<ScheduleData | null>(null);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  // Category: AI suggests (preselected when confident), the uploader confirms or changes it
  const [categoryState, setCategoryState] = useState<CategoryFormState>({ aiApplied: false, touched: false });
  const [categoryDraftKey, setCategoryDraftKey] = useState(() => newDraftKey('upload'));
  // Channels to invite once the video record exists
  const [collaborators, setCollaborators] = useState<CollaboratorRow[]>([]);
  // Playlists the new video is added to as soon as its record exists
  const [selectedPlaylists, setSelectedPlaylists] = useState<string[]>([]);
  const [playlistsRequested, setPlaylistsRequested] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const tusUploadRef = useRef<ResilientUpload | null>(null);
  const uploadStartTimeRef = useRef<number>(0);
  const lastProgressTimeRef = useRef<number>(0);
  const lastBytesUploadedRef = useRef<number>(0);
  const videoIdRef = useRef<string>('');
  const thumbnailUrlRef = useRef<string>('');

  const auth = useAuth();
  // The page's channel picker decides where the video goes, never the session
  const activeChannel = channel;

  const categoryText = useMemo(
    () => formText({ titleEn: metadata.titleEn, titleAr: metadata.titleAr, descriptionEn: metadata.descriptionEn, descriptionAr: metadata.descriptionAr, tags: metadata.tags }),
    [metadata.titleEn, metadata.titleAr, metadata.descriptionEn, metadata.descriptionAr, metadata.tags],
  );
  // Never blocks the upload: suggestions are only asked for while the form is being filled in
  // Hidden when off: no AI category hint unless features.aiCategorySuggest is on
  const { aiCategorySuggest: aiCategoryOn, collaborations: collaborationsOn } = useFeatures(activeChannel?.id ?? null).features;
  const { suggestion: categorySuggestion, loading: categorySuggesting } = useCategorySuggestion({
    draftKey: categoryDraftKey,
    text: categoryText,
    enabled: aiCategoryOn && showMetadataForm && !!selectedFile && !uploadProgress && !categoryState.touched,
    channelId: activeChannel?.id,
  });
  useEffect(() => {
    setCategoryState((prev) => applySuggestion(prev, categorySuggestion));
  }, [categorySuggestion]);

  // Ask in-app before following a link while a transfer or processing is in
  // progress (leaving would abandon the upload)
  const uploadInFlight = uploadProgress?.state === 'uploading' || uploadProgress?.state === 'processing';
  // A deploy while this runs must not reload the page under the upload
  useHoldReloadWhile(uploadInFlight);
  const leaveDialog = useLeaveGuard(uploadInFlight, t.confirmDialog.uploadLeaveBody);

  // The page's channel picker locks once bytes go to a video on this channel
  const workBusy = !!uploadProgress && uploadProgress.state !== 'idle';
  const termsRefusedRef = useRef(false);
  const workHasFile = !!selectedFile;
  useEffect(() => {
    onWorkChange?.({ hasFile: workHasFile, busy: workBusy });
  }, [onWorkChange, workHasFile, workBusy]);

  // File validation
  const validateFile = useCallback((file: File): string | null => {
    if (file.size === 0) return t.upload.emptyFile;

    if (!isAcceptedVideoFile(file)) {
      return fillTemplate(lang, t.upload.invalidType || VIDEO_UPLOAD_ERRORS.INVALID_TYPE, { formats: videoFormatsText(lang) });
    }

    return null;
  }, [lang, t.upload]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleFileSelection = useCallback(async (file: File) => {
    // Each pick gets a number: the length probe below takes up to 8 s, and only the latest pick may act on its answer
    const selection = ++selectionRef.current;
    const validationError = validateFile(file);
    if (validationError) {
      onError(validationError);
      return;
    }
    // The tier's largest file and longest video (#1429); the length is read only while the tier limits it
    const overLimit = await checkFilesAgainstLimits([file], uploadLimits, t, lang, isolateText);
    if (selection !== selectionRef.current) {
      logger.debug('[VideoUpload] A newer file was picked while this one was measured; dropped', { name: file.name });
      return;
    }
    if (overLimit.message) {
      onError(overLimit.message);
      return;
    }

    setSelectedFile(file);
    pickedFileRef.current = file;
    uploadAgainRef.current = false;
    setAlreadyUploaded(null);
    // The same file uploaded before (this browser, this channel): say so instead of uploading it twice.
    // A studio Re-upload targets its own video and is never "already uploaded" here.
    if (!resumeVideoId && activeChannel) {
      const channelForCheck = activeChannel.id;
      void checkPickedFile(file, channelForCheck, {
        resume: async (videoId) => requestUploadResume(getApiUrl(), videoId, await getClientAuthHeaders()),
      }).then((picked) => {
        if (picked.kind === 'uploaded' && pickedFileRef.current === file) setAlreadyUploaded({ videoId: picked.videoId });
      });
    }
    // A re-upload keeps its video's title in each language; a new upload starts from the file name
    if (resumeTitles) {
      setMetadata(prev => ({
        ...prev,
        title: primaryText({ en: resumeTitles.en, ar: resumeTitles.ar }),
        titleEn: resumeTitles.en,
        titleAr: resumeTitles.ar,
      }));
    } else {
      const defaultTitle = resumeTitle || file.name.replace(/\.[^/.]+$/, "");
      setMetadata(prev => ({
        ...prev,
        title: defaultTitle,
        titleEn: defaultTitle,
        titleAr: ''
      }));
    }
    setShowMetadataForm(true);
  }, [onError, validateFile, resumeTitle, resumeTitles, resumeVideoId, activeChannel, uploadLimits, t, lang]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      void handleFileSelection(files[0]);
    }
  }, [handleFileSelection]);

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      void handleFileSelection(files[0]);
    }
  };

  const uploading = uploadProgress?.state === 'uploading';
  // Each box asks in its own language, whatever the page's
  const boxText = (box: 'en' | 'ar') => (box === lang ? t : getTranslations(box)).upload;
  // A translation that lands once the upload has started is dropped: the video was already sent without it
  const uploadingRef = useRef(false);
  useEffect(() => { uploadingRef.current = uploading; }, [uploading]);
  const setTitleIn = (box: 'en' | 'ar', text: string) => setMetadata(prev => (box === 'en' ? { ...prev, titleEn: text, title: text } : { ...prev, titleAr: text }));
  const setDescriptionIn = (box: 'en' | 'ar', text: string) => setMetadata(prev => (box === 'en' ? { ...prev, descriptionEn: text, description: text } : { ...prev, descriptionAr: text }));

  const formatSize = (bytes: number): string => formatBytes(lang, bytes);

  // A re-upload's picked file looks like another one: said, never blocked (the person may have renamed it)
  const reuploadCheck = resumeVideoId && resumeExpected && selectedFile ? checkReuploadFile(selectedFile, resumeExpected) : null;
  const reuploadLook = resumeExpected ? reuploadLookFor(resumeExpected) : null;
  const reuploadWarning = !reuploadCheck?.warn ? null
    : reuploadCheck.warn === 'size' && resumeExpected?.fileSize && selectedFile
      ? t.upload.reuploadSizeDiffers.replace('{picked}', formatSize(selectedFile.size)).replace('{expected}', formatSize(resumeExpected.fileSize))
      : reuploadLook
        // The name keeps to one line unless it is wider than the line (a file name broken at its hyphen reads as two)
        ? t.upload.reuploadNameDiffers.split('{name}').flatMap((part, i) => (i === 0 ? [part] : [<bdi key={i} dir="auto" className="inline-block max-w-full break-all align-bottom font-medium">{reuploadLook.text}</bdi>, part]))
        : null;

  const formatTime = (seconds: number): string => {
    if (!isFinite(seconds) || seconds < 0) return '--:--';
    return formatPlayerTime(lang, seconds);
  };

  // Moves the form into the error state (keeping the last progress) and
  // notifies the page so it can show the failure banner.
  // Step of the running upload, reported with a failure
  const uploadStepRef = useRef<UploadStep>('initiate');

  /**
   * Every failure of this form: reported to the admin Errors page (step,
   * file size and type, HTTP status), shown as a friendly message with the
   * reference. Our own translated messages are kept; raw errors never shown.
   */
  const reportFailure = (error: unknown, step: UploadStep = uploadStepRef.current) => {
    const e = (error ?? {}) as { message?: string; status?: number; serverRef?: string; refusal?: boolean };
    // A creator-tier refusal (no tier, upload limit) is an expected answer, not
    // a failure: its friendly message as is, nothing for the Errors page
    if (e.refusal && e.message) {
      setUploadProgress(prev => ({ percentage: prev?.percentage || 0, state: 'error', error: e.message }));
      onError(e.message);
      return;
    }
    const ref = reportUploadError(step, error, {
      flow: 'single',
      ...(selectedFile ? { file: selectedFile } : {}),
      ...(typeof e.status === 'number' ? { status: e.status } : {}),
      ...(e.serverRef ? { serverRef: e.serverRef } : {}),
    });
    withoutErrorForwarding(() => logger.error(`[VideoUpload] ${step} failed`, { ref, error }));
    const own = new Set<string>([t.upload.sessionMissing, t.upload.authTokenMissing, t.upload.completeFailed, t.upload.processingFailed].filter(Boolean));
    const friendly = e.message && own.has(e.message) ? e.message : t.errors.uploadFailed;
    const message = uploadErrorMessage(friendly, ref, lang);
    setUploadProgress(prev => ({
      percentage: prev?.percentage || 0,
      state: 'error',
      error: message,
    }));
    onError(message);
  };

  const uploadVideo = async () => {
    if (!selectedFile) return;

    // Text still in the tag box goes with the video; what can't be a tag is said before anything uploads
    const tags = commitTags({ tags: metadata.tags ?? [], draft: tagDraft });
    if (tagDraft) setTags(tags);
    if (tagProblem(tags)) {
      onError(tagFieldTranslations(lang).notAdded);
      document.getElementById('upload-tags')?.focus();
      return;
    }

    // Check authentication
    if (!auth.user) {
      onError(t.upload.authRequired || VIDEO_UPLOAD_ERRORS.AUTH_REQUIRED);
      return;
    }

    // Check active channel
    if (!activeChannel) {
      onError(t.errors.channelRequired);
      return;
    }

    // Extract channelId after auth check
    const channelId = activeChannel.id;

    try {
      termsRefusedRef.current = false;
      // Step 1: Initiate upload and get TUS configuration
      setUploadProgress({ percentage: 5, state: 'uploading' });
      onProgress(5);

      const tagsString = tags.tags.join(',');
      const endpoint = tusEndpointFor(getApiUrl());

      // The same file picked again after a reload or a crash resumes its
      // video (same Bunny upload, at its offset) instead of a new one.
      let videoId = '';
      let tusSessionId = '';
      let uploadUrl: string | undefined;
      let fallbackAuthorization: string | undefined;
      // A studio Re-upload targets its video; otherwise the same file picked
      // again resumes the video it was being uploaded into.
      const targetVideoId = resumeVideoId || findRememberedUpload(selectedFile, channelId)?.videoId;
      if (targetVideoId) {
        let resumed: ReauthoriseResult | null = null;
        let lastError: unknown = null;
        for (let attempt = 0; attempt < (resumeVideoId ? 3 : 1) && !resumed; attempt++) {
          if (attempt) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
          try {
            resumed = await requestUploadResume(getApiUrl(), targetVideoId, await getClientAuthHeaders());
          } catch (error) {
            lastError = error;
            logger.warn('[VideoUpload] Resume check failed', { videoId: targetVideoId, attempt, error });
          }
        }
        if (resumed?.kind === 'grant') {
          videoId = targetVideoId;
          tusSessionId = resumed.tusSessionId;
          uploadUrl = grantedUploadUrl(endpoint, resumed, selectedFile);
          thumbnailUrlRef.current = '';
          rememberUpload(selectedFile, channelId, videoId);
        } else if (resumeVideoId) {
          // The user asked for this video: say why, never create another one.
          if (resumed?.kind === 'completed') throw new Error(t.upload.reuploadAlreadyDone);
          throw new Error(resumed?.kind === 'gone' ? resumed.message : (lastError instanceof Error ? lastError.message : VIDEO_UPLOAD_ERRORS.UPLOAD_FAILED));
        } else if (resumed?.kind === 'completed' && !uploadAgainRef.current) {
          // Already uploaded (the pick-time check had not answered yet): no second video unless asked
          setUploadProgress(null);
          onProgress(0);
          setAlreadyUploaded({ videoId: targetVideoId });
          return;
        } else {
          forgetUpload(selectedFile, channelId);
        }
      }

      if (!videoId) {
        uploadStepRef.current = 'initiate';
        // Same file again (another tab or browser, storage cleared): the server
        // reuses its unfinished video and hands back its upload at the offset
        const fingerprint = await tryFileFingerprint(selectedFile);
        const initiateResult = await initiateVideoUpload(
          {
            title: primaryText({ en: metadata.titleEn, ar: metadata.titleAr }) || metadata.title,
            titleLocalized: {
              en: metadata.titleEn,
              ar: metadata.titleAr
            },
            description: metadata.descriptionEn || metadata.description,
            descriptionLocalized: {
              en: metadata.descriptionEn || '',
              ar: metadata.descriptionAr || ''
            },
            // When scheduling is enabled, video must be private until scheduled publish date
            isPublic: scheduleData || saveAsDraft ? false : metadata.isPublic,
            ...(!scheduleData && !saveAsDraft && !metadata.isPublic && metadata.isUnlisted ? { visibility: 'unlisted' } : {}),
            ...(saveAsDraft && !scheduleData ? { isDraft: true } : {}),
            tags: tagsString,
            category: categoryState.category,
            // The video adopts this form's suggestion and records whether the uploader kept it
            categorySuggestionKey: categoryDraftKey,
            format: metadata.format,
            fileSize: selectedFile.size,
            // The length read on the page when the tier limits it, so the server checks it too
            ...(measuredSeconds(selectedFile) ? { durationSeconds: measuredSeconds(selectedFile) } : {}),
            mimeType: videoMimeTypeOf(selectedFile),
            thumbnail: selectedThumbnail ? {
              type: selectedThumbnail.type,
              data: selectedThumbnail.data,
              position: selectedThumbnail.position,
              filename: selectedThumbnail.filename,
              ...(selectedThumbnail.video ? { video: selectedThumbnail.video } : {}),
            } : undefined,
            ...(fingerprint ? { fingerprint } : {}),
          },
          channelId
        );

        if (!initiateResult.success || !initiateResult.result) {
          // A creator-tier refusal (no tier, upload limit) in the user's words; never the server's text
          const refusal = creatorRefusalMessage(t, initiateResult, lang);
          if (refusal) {
            logger.warn('[VideoUpload] Upload refused', { code: initiateResult.code, retryAfter: initiateResult.retryAfter });
            if (initiateResult.code === 'uploads_by_invitation') void refreshCreatorAccess();
            if (initiateResult.code === 'terms_required') {
              // Not a failed upload: the form is as it was, and goes on once they are accepted
              markCreatorTermsRequired();
              termsRefusedRef.current = true;
              setUploadProgress(null);
              onProgress(0);
              onError(refusal);
              return;
            }
            throw Object.assign(new Error(refusal), { refusal: true });
          }
          throw Object.assign(new Error(initiateResult.error || VIDEO_UPLOAD_ERRORS.UPLOAD_FAILED), { status: initiateResult.status, serverRef: initiateResult.serverRef });
        }

        const { videoId: newVideoId, tusSessionId: newSessionId, authToken, thumbnailUrl: returnedThumbnailUrl, tusUploadId } = initiateResult.result;
        videoId = newVideoId;
        tusSessionId = newSessionId || '';
        uploadUrl = tusUploadId ? `${endpoint}/${tusUploadId}` : undefined;
        if (initiateResult.result.reused) logger.info('[VideoUpload] Reusing the unfinished upload of this file', { videoId, resumable: !!tusUploadId });
        fallbackAuthorization = authToken ? `Bearer ${authToken}` : undefined;
        thumbnailUrlRef.current = returnedThumbnailUrl || '';

        if (!newSessionId) {
          throw new Error(t.upload.sessionMissing);
        }

        if (!authToken) {
          throw new Error(t.upload.authTokenMissing);
        }
        rememberUpload(selectedFile, channelId, videoId);
      }
      videoIdRef.current = videoId;
      // The record exists: invite its collaborators and queue its playlist adds now (never blocks or fails the upload)
      if (collaborators.length > 0 && !resumeVideoId) {
        void inviteCollaborators(channelId, videoId, collaborators).then((outcome) => onCollaborators?.(videoId, channelId, outcome));
      }
      if (selectedPlaylists.length > 0 && !resumeVideoId) {
        onVideoReady?.(videoId, selectedPlaylists);
        setPlaylistsRequested(true);
      }

      // Step 2: Create TUS upload using secure proxy endpoint
      uploadStartTimeRef.current = Date.now();
      lastProgressTimeRef.current = Date.now();
      lastBytesUploadedRef.current = 0;

      // Transient failures (deploys, KV/Bunny hiccups, network) are retried at
      // the server's offset, with a fresh token on every request; a lost
      // session re-authorises the same video (see resilient-tus.ts).
      const upload = new ResilientUpload({
        file: selectedFile,
        endpoint,
        videoId,
        tusSessionId,
        uploadUrl,
        metadata: {
          filename: selectedFile.name,
          filetype: videoMimeTypeOf(selectedFile),
        },
        getAuthorization: async (force) => {
          const token = await fetchClientAuthToken(force);
          return token ? `Bearer ${token}` : fallbackAuthorization ?? null;
        },
        reauthorise: async (vid) => requestUploadResume(getApiUrl(), vid, await getClientAuthHeaders()),
        reportFailure: async (vid, reason) => reportUploadFailure(getApiUrl(), vid, await getClientAuthHeaders(), reason),
        onReconnecting: (reconnecting) => {
          setUploadProgress(prev => prev && prev.state === 'uploading' ? { ...prev, reconnecting } : prev);
        },
        onError: (error) => {
          reportFailure(error, 'tus');
        },
        onProgress: (bytesUploaded, bytesTotal) => {
          const percent = Math.round((bytesUploaded / bytesTotal) * 100);
          const adjustedPercent = Math.min(percent * 0.7, 70); // Map to 0-70%

          // Calculate upload speed
          const now = Date.now();
          const timeDelta = (now - lastProgressTimeRef.current) / 1000; // seconds
          const bytesDelta = bytesUploaded - lastBytesUploadedRef.current;

          let speed = 0;
          let timeRemaining = 0;

          if (timeDelta > 0.5) { // Update every 0.5 seconds
            speed = bytesDelta / timeDelta; // bytes per second
            const bytesRemaining = bytesTotal - bytesUploaded;
            timeRemaining = speed > 0 ? bytesRemaining / speed : 0;

            lastProgressTimeRef.current = now;
            lastBytesUploadedRef.current = bytesUploaded;
          } else {
            // Use previous speed calculation
            const totalTime = (now - uploadStartTimeRef.current) / 1000;
            speed = totalTime > 0 ? bytesUploaded / totalTime : 0;
            const bytesRemaining = bytesTotal - bytesUploaded;
            timeRemaining = speed > 0 ? bytesRemaining / speed : 0;
          }

          // tus-js-client reports progress before every PATCH, retries included:
          // keep "Reconnecting" until onReconnecting(false) (a chunk was accepted)
          setUploadProgress(prev => ({
            percentage: adjustedPercent,
            state: 'uploading',
            speed,
            bytesUploaded,
            bytesTotal,
            timeRemaining,
            reconnecting: prev?.state === 'uploading' ? prev.reconnecting : undefined,
          }));
          onProgress(adjustedPercent);
        },
        // tus-js-client does not await onSuccess, so every failure in here
        // must be caught and reported or the form stays in "processing".
        // The file stays remembered (resume-store.ts): picking it again says "Already uploaded"
        onSuccess: () => {
          finishUpload().catch((error: unknown) => {
            reportFailure(error);
          });
        },
      });

      const finishUpload = async () => {
          setUploadProgress({ percentage: 75, state: 'processing' });
          onProgress(75);

          // Step 3: Complete upload
          uploadStepRef.current = 'complete';
          const completeResult = await completeVideoUpload(
            videoId,
            channelId,
            selectedFile.size,
            undefined // Duration will be detected by Bunny.net
          );

          if (!completeResult.success) {
            const refusal = creatorRefusalMessage(t, completeResult, lang);
            if (refusal) throw Object.assign(new Error(refusal), { refusal: true });
            throw Object.assign(new Error(completeResult.error || t.upload.completeFailed), { status: completeResult.status, serverRef: completeResult.serverRef });
          }

          // The bytes are uploaded. Processing continues on the server (its
          // check loop finishes the record and notifies the uploader), so the
          // page shows "Upload complete, processing" now instead of waiting here.
          logger.debug('[VideoUpload] Upload complete; processing continues on the server', { videoId });

          setUploadProgress({ percentage: 100, state: 'complete' });
          onProgress(100);

          // Track scheduling result for video object
          let schedulingInfo: {
            scheduledPublishDate?: string;
            scheduledPublishTimezone?: string;
            scheduledPublishStatus?: 'scheduled' | 'publishing' | 'published' | 'failed' | 'cancelled';
          } = {};

          // If scheduled, create schedule after upload
          if (scheduleData) {
            try {
              const scheduleResult = await scheduleUploadedVideo(
                videoId,
                scheduleData.scheduledPublishDate,
                scheduleData.timezone,
                scheduleData.notifyOnPublish,
                channelId
              );

              if (scheduleResult?.success && scheduleResult.result) {
                // Store scheduling info to include in video object
                schedulingInfo = {
                  scheduledPublishDate: scheduleResult.result.scheduledPublishDate,
                  scheduledPublishTimezone: scheduleResult.result.timezone,
                  scheduledPublishStatus: scheduleResult.result.status,
                };
                logger.debug('Video scheduled successfully:', schedulingInfo);
                setScheduleError(null);
              } else {
                // The Terms changed since the upload began: said in those words, nothing for the Errors page
                const refusal = creatorRefusalMessage(t, scheduleResult, lang);
                if (scheduleResult?.code === 'terms_required') markCreatorTermsRequired();
                const said = refusal ?? uploadErrorMessage(t.errors.genericError, reportUploadError('schedule', scheduleResult?.error || 'Scheduling failed', { flow: 'single', videoId, ...(selectedFile ? { file: selectedFile } : {}) }), lang);
                setScheduleError(t.upload.scheduleFailed.replace('{error}', said));
              }
            } catch (schedError) {
              const ref = reportUploadError('schedule', schedError, { flow: 'single', videoId, ...(selectedFile ? { file: selectedFile } : {}) });
              setScheduleError(t.upload.scheduleFailed.replace('{error}', uploadErrorMessage(t.errors.genericError, ref, lang)));
            }
          }

          // Create video object for callback
          const videoData: VideoObject = {
            id: videoId,
            title: primaryText({ en: metadata.titleEn, ar: metadata.titleAr }) || metadata.title,
            titleLocalized: { en: metadata.titleEn, ar: metadata.titleAr },
            description: metadata.description || null,
            thumbnailUrl: thumbnailUrlRef.current,
            // Playback comes from our API (GET /api/videos/:id/playback), never a provider URL built here
            videoUrl: '',
            userId: auth.user?.id || '',
            channel: channelId,
            channelId: channelId,
            channelAvatarUrl: activeChannel.avatarUrl || '',
            channelName: activeChannel.name || auth.user?.email || 'Unknown',
            dateCreated: new Date().toISOString(),
            dateModified: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            views: 0,
            availableResolutions: [],
            likesCount: 0,
            dislikesCount: 0,
            commentsCount: 0,
            comments: [],
            likes: [],
            dislikes: [],
            // When scheduled, video is private until scheduled publish date
            isPublic: scheduleData || saveAsDraft ? false : metadata.isPublic,
            ...(!scheduleData && !saveAsDraft && !metadata.isPublic && metadata.isUnlisted ? { isUnlisted: true } : {}),
            isLive: false,
            // Include scheduling fields if video was scheduled
            ...(schedulingInfo.scheduledPublishDate && {
              scheduledPublishDate: schedulingInfo.scheduledPublishDate,
              scheduledPublishTimezone: schedulingInfo.scheduledPublishTimezone,
              scheduledPublishStatus: schedulingInfo.scheduledPublishStatus,
            }),
          };

          // Reset form
          resetForm();
          onUploadComplete(videoData);
      };

      tusUploadRef.current = upload;
      uploadStepRef.current = 'tus';
      await upload.start();

    } catch (error: unknown) {
      reportFailure(error);
    }
  };

  const pauseUpload = () => {
    if (tusUploadRef.current) {
      void tusUploadRef.current.abort();
      setUploadProgress(prev => prev ? { ...prev, state: 'paused', reconnecting: false } : null);
    }
  };

  const resumeUpload = () => {
    if (tusUploadRef.current) {
      void tusUploadRef.current.start();
      setUploadProgress(prev => prev ? { ...prev, state: 'uploading' } : null);
    }
  };

  const cancelUpload = () => {
    if (tusUploadRef.current) {
      void tusUploadRef.current.abort(true); // Remove fingerprint
      tusUploadRef.current = null;
    }
    if (selectedFile && activeChannel) forgetUpload(selectedFile, activeChannel.id);
    resetForm();
  };

  const retryUpload = () => {
    // Resume the existing TUS upload (same video record) when the transfer or
    // the completion step failed; only start over when initiate itself failed.
    if (tusUploadRef.current) {
      setUploadProgress(prev => prev ? { ...prev, state: 'uploading', error: undefined } : null);
      void tusUploadRef.current.start();
      return;
    }
    setUploadProgress(null);
    uploadVideo();
  };

  // The Terms were accepted on this page: the upload they refused starts, once per acceptance
  const retryRef = useRef(retryUpload);
  retryRef.current = retryUpload;
  useEffect(() => {
    if (!termsAccepted || !termsRefusedRef.current) return;
    retryRef.current();
  }, [termsAccepted]);

  const resetForm = () => {
    termsRefusedRef.current = false;
    setSelectedFile(null);
    pickedFileRef.current = null;
    uploadAgainRef.current = false;
    setAlreadyUploaded(null);
    setShowMetadataForm(false);
    setUploadProgress(null);
    // Clear the page-level progress banner as well
    onProgress(0);
    tusUploadRef.current = null;
    videoIdRef.current = '';
    setSelectedThumbnail(null);
    setScheduleData(null);
    setScheduleError(null);
    setCategoryState({ aiApplied: false, touched: false });
    setCategoryDraftKey(newDraftKey('upload'));
    setCollaborators([]);
    setSelectedPlaylists([]);
    setPlaylistsRequested(false);
    setTagDraft('');
    setMetadata({
      title: '',
      titleEn: '',
      titleAr: '',
      description: '',
      descriptionEn: '',
      descriptionAr: '',
      tags: [],
      isPublic: true,
      format: 'auto',
    });
  };

  // Stable identity: TemplateSelector must not re-run its loader (and re-apply the
  // default template over the user's edits) on every render.
  const handleTemplateApply = useCallback((processedMetadata: ProcessedMetadata) => {
    setMetadata(prev => ({
      ...prev,
      titleEn: processedMetadata.titleLocalized?.en || processedMetadata.title || prev.titleEn,
      titleAr: processedMetadata.titleLocalized?.ar || prev.titleAr,
      title: processedMetadata.title || prev.title,
      descriptionEn: processedMetadata.descriptionLocalized?.en || processedMetadata.description || prev.descriptionEn,
      descriptionAr: processedMetadata.descriptionLocalized?.ar || prev.descriptionAr,
      description: processedMetadata.description || prev.description,
      tags: processedMetadata.tags || prev.tags,
      isPublic: processedMetadata.visibility ? processedMetadata.visibility === 'public' : prev.isPublic,
      isUnlisted: processedMetadata.visibility ? processedMetadata.visibility === 'unlisted' : prev.isUnlisted,
    }));
    // A template's category is the uploader's choice
    if (isKnownCategory(processedMetadata.category)) {
      const category = processedMetadata.category;
      setCategoryState(pickCategory(category));
    }
  }, []);

  // The user chose to upload the same file again: a new video (initiate creates one, as the old one is finished)
  const uploadAgainAsNew = () => {
    uploadAgainRef.current = true;
    if (selectedFile && activeChannel) forgetUpload(selectedFile, activeChannel.id);
    setAlreadyUploaded(null);
  };

  if (alreadyUploaded && selectedFile) {
    return (
      <AlreadyUploadedPanel
        fileName={selectedFile.name}
        videoId={alreadyUploaded.videoId}
        className={className}
        onUploadAgain={uploadAgainAsNew}
        onChooseAnother={resetForm}
      />
    );
  }

  if (showMetadataForm && selectedFile) {
    return (
      <div
        className={`bg-white dark:bg-gray-800 rounded-lg p-6 shadow-lg ${className}`}
        data-testid="upload-details"
      >
        {leaveDialog}
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
            {t.upload.videoDetails}
          </h3>
          <button
            type="button"
            onClick={resetForm}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
            disabled={uploadProgress?.state === 'uploading'}
            aria-label={t.upload.closeForm}
            data-testid="upload-close"
          >
            <X size={20} />
          </button>
        </div>

        <div className="mb-4">
          <p className="text-sm text-gray-600 dark:text-gray-400 mb-2">{t.upload.selectFile}:</p>
          <p className="font-medium text-gray-900 dark:text-white" data-testid="upload-file-name">{selectedFile.name}</p>
          <p className="text-sm text-gray-500">
            {formatSize(selectedFile.size)}
          </p>
          {reuploadWarning && (
            <div
              role="status"
              data-testid="upload-reupload-mismatch"
              data-warn={reuploadCheck?.warn ?? undefined}
              className="mt-3 flex items-start gap-2 rounded-md border border-[var(--fanous-color-accent)] bg-[var(--fanous-color-surface)] p-3 text-sm text-[var(--fanous-color-text-primary)]"
            >
              <AlertCircle size={16} className="mt-0.5 flex-shrink-0 text-[var(--fanous-color-accent)]" aria-hidden="true" />
              <span className="break-words">{reuploadWarning}</span>
            </div>
          )}
        </div>

        {uploadProgress && (
          <div className="mb-6" data-testid="upload-progress" data-state={uploadProgress.state}>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <span className="text-sm font-medium text-gray-700 dark:text-gray-300" data-testid="upload-progress-status">
                {uploadProgress.state === 'uploading' && (uploadProgress.reconnecting ? <span data-testid="upload-reconnecting" role="status">{t.upload.reconnecting}</span> : t.upload.uploading)}
                {uploadProgress.state === 'paused' && t.upload.paused}
                {uploadProgress.state === 'processing' && t.upload.processingVideo}
                {uploadProgress.state === 'complete' && t.upload.uploadComplete}
                {uploadProgress.state === 'error' && t.upload.uploadFailed}
              </span>
              <span className="text-sm text-gray-500" data-testid="upload-progress-percent">{formatPercent(lang, Math.round(uploadProgress.percentage) / 100)}</span>
            </div>

            <div
              className="w-full bg-gray-200 rounded-full h-2 mb-2"
              role="progressbar"
              aria-label={t.upload.uploadProgress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(uploadProgress.percentage)}
            >
              <div
                className={`h-2 rounded-full transition-all duration-300 ${
                  uploadProgress.state === 'error'
                    ? 'bg-red-600'
                    : uploadProgress.state === 'complete'
                    ? 'bg-green-600'
                    : uploadProgress.state === 'paused'
                    ? 'bg-brand'
                    : 'bg-blue-600'
                }`}
                style={{ width: `${uploadProgress.percentage}%` }}
              ></div>
            </div>

            {/* Upload stats */}
            {uploadProgress.state === 'uploading' && uploadProgress.bytesUploaded && uploadProgress.bytesTotal && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
                <span>
                  {t.upload.bytesUploaded}: {formatSize(uploadProgress.bytesUploaded)} / {formatSize(uploadProgress.bytesTotal)}
                </span>
                {uploadProgress.speed && (
                  <span>
                    {t.upload.speed}: {formatSize(uploadProgress.speed)}/s
                  </span>
                )}
                {uploadProgress.timeRemaining && (
                  <span>
                    {t.upload.timeRemaining}: {formatTime(uploadProgress.timeRemaining)}
                  </span>
                )}
              </div>
            )}

            {uploadProgress.error && (
              <div className="flex items-center mt-2 text-red-600" role="alert" data-testid="upload-error">
                <AlertCircle size={16} className="me-1" />
                <span className="text-sm">{uploadProgress.error}</span>
              </div>
            )}

            {/* Schedule error - shown after upload completes but scheduling failed */}
            {scheduleError && uploadProgress.state === 'complete' && (
              <div className="flex items-start mt-3 p-3 bg-brand-soft dark:bg-brand-soft text-brand-ink dark:text-brand-ink rounded-lg">
                <AlertCircle size={16} className="me-2 mt-0.5 flex-shrink-0" />
                <span className="text-sm">{scheduleError}</span>
              </div>
            )}
          </div>
        )}

        <div className="space-y-4 mb-6">
          {/* Template Selector */}
          <TemplateSelector
            onTemplateApply={handleTemplateApply}
            channelName={activeChannel?.names?.channelName || activeChannel?.name || auth.user?.channelName || auth.user?.email}
            channelNameLocalized={activeChannel?.names?.channelNameLocalized}
            uploaderName={auth.user?.name || auth.user?.email}
          />

          {/* Titles and descriptions: English and Arabic side by side; a title in one language is enough */}
          <BilingualPair
            legend={t.video.videoTitle}
            labels={{ en: t.video.titleEnglish ?? t.bulkEdit.rename.langEn, ar: t.video.titleArabic ?? t.bulkEdit.rename.langAr }}
            textOf={(box) => (box === 'en' ? metadata.titleEn : metadata.titleAr)}
            onTranslated={(box, text) => { if (!uploadingRef.current) setTitleIn(box, text); }}
            translates={() => !uploading}
            field="title"
            idPrefix="upload-title"
            testId="upload-title-pair"
          >
            {(box, { heading }) => (
              <input
                type="text"
                value={box === 'en' ? metadata.titleEn : metadata.titleAr}
                onChange={(e) => setTitleIn(box, e.target.value)}
                className={`${inputClass} aun-disabled-field`}
                placeholder={box === 'en' ? boxText('en').titlePlaceholderEn : boxText('ar').titlePlaceholderAr}
                aria-labelledby={heading}
                data-testid={`upload-title-${box}`}
                dir={box === 'ar' ? 'rtl' : 'ltr'}
                lang={box}
                required={!hasAnyLanguage({ en: metadata.titleEn, ar: metadata.titleAr })}
                aria-describedby="upload-title-help"
                disabled={uploading}
              />
            )}
          </BilingualPair>
          <p id="upload-title-help" className={`${hintClass} !-mt-2`}>{t.upload.titleOneLanguage}</p>

          <CaptionTitleSuggestion videoId={resumeVideoId} title={metadata.titleEn} localized={{ ar: metadata.titleAr }}
            saveOnAccept onAccept={({ ar, en }) => setMetadata((current) => ({ ...current, title: en, titleEn: en, titleAr: ar }))} />

          <BilingualPair
            legend={t.video.videoDescription}
            labels={{ en: t.video.descriptionEnglish ?? t.bulkEdit.fields.descriptionEn, ar: t.video.descriptionArabic ?? t.bulkEdit.fields.descriptionAr }}
            textOf={(box) => (box === 'en' ? metadata.descriptionEn : metadata.descriptionAr) ?? ''}
            onTranslated={(box, text) => { if (!uploadingRef.current) setDescriptionIn(box, text); }}
            translates={() => !uploading}
            field="description"
            idPrefix="upload-description"
            testId="upload-description-pair"
          >
            {(box, { heading }) => (
              <textarea
                value={box === 'en' ? metadata.descriptionEn : metadata.descriptionAr}
                onChange={(e) => setDescriptionIn(box, e.target.value)}
                rows={3}
                className={`${inputClass} resize-y py-2 aun-disabled-field`}
                placeholder={box === 'en' ? boxText('en').descriptionPlaceholderEn : boxText('ar').descriptionPlaceholderAr}
                aria-labelledby={heading}
                data-testid={`upload-description-${box}`}
                dir={box === 'ar' ? 'rtl' : 'ltr'}
                lang={box}
                disabled={uploading}
              />
            )}
          </BilingualPair>

          {/* A re-upload keeps the tags its video has */}
          {!resumeVideoId && (
            <TagField value={{ tags: metadata.tags ?? [], draft: tagDraft }} onChange={setTags} channelId={activeChannel?.id}
              video={{ title: { ar: metadata.titleAr, en: metadata.titleEn }, description: { ar: metadata.descriptionAr, en: metadata.descriptionEn } }}
              disabled={uploading} inputId="upload-tags" testId="upload-tags" />
          )}

          {/* Category Selector */}
          <CategorySelector
            value={categoryState.category}
            onChange={(category) => setCategoryState(pickCategory(category))}
            suggestion={categorySuggestion}
            aiSelected={categoryState.aiApplied}
            suggesting={categorySuggesting}
            disabled={uploadProgress?.state === 'uploading'}
          />

          {/* Playlists: picked or created here, added once the video record exists */}
          {playlists && !resumeVideoId && (
            <PlaylistPicker
              id="upload-playlists"
              testId="upload-playlists"
              label={t.playlist.upload.label}
              hint={t.playlist.upload.hint}
              playlists={playlists.list}
              loading={playlists.loading}
              failed={playlists.failed}
              selected={selectedPlaylists}
              onChange={setSelectedPlaylists}
              onCreate={playlists.create}
              disabled={uploadProgress?.state === 'uploading'}
              locked={playlistsRequested}
            />
          )}

          {collaborationsOn && !resumeVideoId && activeChannel?.id && (
            <CollaboratorsField channelId={activeChannel.id} rows={collaborators} onChange={setCollaborators} max={maxCollaborators} disabled={uploadProgress?.state === 'uploading'} />
          )}

          {/* Upload as Short / as video (wins over detection) */}
          <VideoFormatChoice
            value={metadata.format}
            onChange={(format) => setMetadata(prev => ({ ...prev, format }))}
            name="videoUploadFormat"
            testIdPrefix="video-upload-format"
            disabled={uploadProgress?.state === 'uploading'}
          />

          <div className="space-y-1">
            <div className="flex items-center">
              <input
                type="checkbox"
                id="isPublic"
                checked={scheduleData ? false : metadata.isPublic}
                onChange={(e) => setMetadata(prev => ({ ...prev, isPublic: e.target.checked }))}
                className="h-4 w-4 text-blue-600 focus:ring-blue-500 border-gray-300 rounded aun-disabled-field"
                disabled={uploadProgress?.state === 'uploading' || !!scheduleData}
                data-testid="upload-is-public"
              />
              <label htmlFor="isPublic" className={`ms-2 block text-sm ${scheduleData ? 'text-gray-400 dark:text-gray-500' : 'text-gray-700 dark:text-gray-300'}`}>
                {t.upload.makePublic}
              </label>
            </div>
            {!scheduleData && !metadata.isPublic && (
              <div className="flex items-center ms-6">
                <input
                  type="checkbox"
                  id="isUnlisted"
                  checked={!!metadata.isUnlisted}
                  onChange={(e) => setMetadata(prev => ({ ...prev, isUnlisted: e.target.checked }))}
                  className="h-4 w-4 rounded border-[var(--fanous-color-outline)] accent-[var(--fanous-color-primary)] focus:ring-[var(--fanous-color-focus-ring)] aun-disabled-field"
                  disabled={uploadProgress?.state === 'uploading' || saveAsDraft}
                  data-testid="upload-is-unlisted"
                />
                <label htmlFor="isUnlisted" className="ms-2 block text-sm text-[var(--fanous-color-text-secondary)]">
                  {t.upload.makeUnlisted}
                </label>
              </div>
            )}
            {scheduleData && (
              <p className="text-xs text-blue-600 dark:text-blue-400 ms-6">
                {t.upload.privateUntilScheduled}
              </p>
            )}
            {!scheduleData && (
              <div className="flex items-center">
                <input
                  type="checkbox"
                  id="saveAsDraft"
                  checked={saveAsDraft}
                  onChange={(e) => setSaveAsDraft(e.target.checked)}
                  className="h-4 w-4 rounded border-border accent-[var(--fanous-color-primary)] aun-disabled-field"
                  disabled={uploadProgress?.state === 'uploading'}
                  data-testid="upload-save-draft"
                />
                <label htmlFor="saveAsDraft" className="ms-2 block text-sm">{t.studio.saveAsDraft}</label>
              </div>
            )}
          </div>

          {/* Thumbnail Upload Section */}
          <ThumbnailUploadSection
            videoFile={selectedFile}
            onThumbnailSelect={setSelectedThumbnail}
            disabled={uploadProgress?.state === 'uploading'}
          />

          {/* Schedule Selector - Always available for scheduling future publish */}
          <ScheduleDateTimeSelector
            onScheduleChange={setScheduleData}
            disabled={uploadProgress?.state === 'uploading'}
          />
        </div>

        {termsNotice}
        <div className="flex gap-3">
          {!uploadProgress || uploadProgress.state === 'idle' ? (
            <>
              <UploadButton
                onClick={uploadVideo}
                text={t.upload.uploadTitle}
                disabled={!hasAnyLanguage({ en: metadata.titleEn, ar: metadata.titleAr })}
                className="flex-1 justify-center"
                showIcon={false}
                testId="upload-submit"
              />
              <button
                type="button"
                onClick={resetForm}
                data-testid="upload-cancel-form"
                className="px-4 py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-500"
              >
                {t.common.cancel}
              </button>
            </>
          ) : uploadProgress.state === 'uploading' ? (
            <>
              <button
                type="button"
                onClick={pauseUpload}
                data-testid="upload-pause"
                className="flex-1 bg-brand text-on-brand px-4 py-2 rounded-md hover:bg-brand-hover focus:outline-none focus:ring-2 focus:ring-brand font-medium flex items-center justify-center gap-2"
              >
                <Pause size={16} />
                {t.upload.pause}
              </button>
              <button
                type="button"
                onClick={cancelUpload}
                data-testid="upload-cancel"
                className="px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-red-500 font-medium"
              >
                {t.upload.cancel}
              </button>
            </>
          ) : uploadProgress.state === 'paused' ? (
            <>
              <button
                type="button"
                onClick={resumeUpload}
                data-testid="upload-resume"
                className="flex-1 bg-green-600 text-white px-4 py-2 rounded-md hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-500 font-medium flex items-center justify-center gap-2"
              >
                <Play size={16} />
                {t.upload.resume}
              </button>
              <button
                type="button"
                onClick={cancelUpload}
                data-testid="upload-cancel"
                className="px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-red-500 font-medium"
              >
                {t.upload.cancel}
              </button>
            </>
          ) : uploadProgress.state === 'error' ? (
            <>
              <button
                type="button"
                onClick={retryUpload}
                data-testid="upload-retry"
                className="flex-1 bg-blue-600 text-white px-4 py-2 rounded-md hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium flex items-center justify-center gap-2"
              >
                <RotateCcw size={16} />
                {t.upload.retry}
              </button>
              <button
                type="button"
                onClick={cancelUpload}
                data-testid="upload-cancel-form"
                className="px-4 py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-500"
              >
                {t.common.cancel}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={resetForm}
              data-testid="upload-close-form"
              disabled={uploadProgress.state === 'processing'}
              className="flex-1 bg-gray-600 text-white px-4 py-2 rounded-md hover:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-500 font-medium aun-disabled-primary disabled:cursor-not-allowed"
            >
              {t.common.close}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={className}>
      {leaveDialog}
      <div
        className={`relative border-2 border-dashed rounded-lg p-12 text-center transition-colors ${
          isDragOver
            ? 'border-blue-400 bg-blue-50 dark:bg-blue-900/20'
            : 'border-gray-300 dark:border-gray-600 hover:border-gray-400 dark:hover:border-gray-500'
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-testid="upload-dropzone"
        data-drag-over={isDragOver ? 'true' : 'false'}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={VIDEO_PICKER_ACCEPT}
          onChange={handleFileInputChange}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          multiple={false}
          aria-label={t.upload.selectFile}
          data-testid="upload-file-input"
        />

        <div className="flex flex-col items-center">
          <Upload
            size={48}
            className={`mb-4 ${
              isDragOver ? 'text-blue-500' : 'text-gray-400 dark:text-gray-500'
            }`}
          />
          <h3 className="text-lg font-medium text-gray-900 dark:text-white mb-2">
            {isDragOver ? t.upload.dropHere : t.upload.uploadTitle}
          </h3>
          <p className="text-gray-600 dark:text-gray-400 mb-4">
            {t.upload.dragDropFiles}
          </p>
          {/* Only the formats here; the tier's size and length limits (#1429) are in the page's guidelines */}
          <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="upload-supported-formats">
            {/* Arabic copy takes the Arabic comma «،», never the Latin one */}
            {t.upload.supports} {videoFormatsText(lang)}
          </p>
        </div>
      </div>
    </div>
  );
};

export default VideoUpload;
