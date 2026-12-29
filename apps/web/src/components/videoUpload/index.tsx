'use client';
import { DEFAULT_MAX_COLLABORATORS, fillTemplate, formatBytes, tagFieldTranslations, type ChannelNameFields, type TierUploadLimits, type UploadPhase, type UploadStop, type UploadTimeLeft } from '@al-ummah/shared-types';
import { hasAnyLanguage, primaryText } from '@/lib/localized-input';
import { logger } from '@/lib/logger-client';
import { withoutErrorForwarding } from '@/lib/errors/reporter';
import { reportUploadError, uploadErrorMessage, type UploadStep } from '@/lib/upload/report-upload-error';
import React, { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { ResilientUpload, UploadStopped, reportUploadFailure, requestUploadResume, tusEndpointFor, type ReauthoriseResult } from "@/lib/upload/resilient-tus";
import { findRememberedUpload, forgetUpload, rememberUpload, updateRemembered } from "@/lib/upload/resume-store";
import { UploadLine } from "@/lib/upload/line";
import { isTransientStatus, retryWaitMs, waitForRetry } from "@/lib/upload/network-wake";
import { rowView, type RowAction } from "@/lib/upload/row-view";
import { grantedUploadUrl, initiatedUploadUrl } from "@/lib/upload/same-upload";
import { isSameFile } from "@/lib/upload/unfinished";
import { UploadRow } from "./UploadRow";
import { useVideoPicker } from "./useVideoPicker";
import { tryFileFingerprint } from "@/lib/upload/fingerprint";
import { checkPickedFile } from "@/lib/upload/picked-file";
import { CaptionTitleSuggestion } from '@/components/videoEdit/CaptionTitleSuggestion';
import { AlreadyUploadedPanel } from "./AlreadyUploadedPanel";
import { fetchUploadAuthorization, getClientAuthHeaders } from "@/lib/auth/client-token";
import { VideoObject } from "@/interfaces";
import { useAuth } from "@/components/AuthProvider/authContext";
import { VIDEO_UPLOAD_ERRORS } from "@/lib/constants/uploadConfig";
import { filesOverLimits, measuredSeconds, NO_UPLOAD_LIMITS } from "@/lib/upload/tier-limits";
import { VIDEO_PICKER_ACCEPT, isAcceptedVideoFile, videoFormatsText, videoMimeTypeOf } from "@/lib/upload/video-formats";
import { Upload, X, AlertCircle } from "lucide-react";
import { initiateVideoUpload, completeVideoUpload, scheduleUploadedVideo, SIGNED_OUT_CODE, type ApiResult } from "@/lib/api/upload-client";
import { creatorRefusalMessage, stopOfRefusal } from "@/lib/upload/friendly-error";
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
  /** The upload waits for the person to sign in: somewhere this page is not left for */
  onSignIn?: () => void;
  onReadTerms?: () => void;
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

const ROW_STATUS = { idle: 'pending', uploading: 'uploading', paused: 'paused', processing: 'processing', complete: 'completed', error: 'failed' } as const;

interface UploadProgress {
  /** The share the server has */
  percentage: number;
  state: UploadState;
  error?: string;
  phase?: UploadPhase;
  timeLeft?: UploadTimeLeft | null;
  goingOnFrom?: number;
  stop?: UploadStop;
}

/** The person paused or cancelled while the server could not be asked: this start of the upload ends quietly. */
class LeftBehind extends Error {}

/** A page that is sending says so this often, so no other tab touches its upload. */
const SENDING_BEAT_MS = 30_000;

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
  onSignIn,
  onReadTerms,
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
  // Each start of the upload has its own signal: pause, cancel and leaving the page end what it still waits for
  const startRef = useRef<AbortController | null>(null);
  const [slow, setSlow] = useState(false);
  const lineRef = useRef<UploadLine | null>(null);
  lineRef.current ??= new UploadLine((state) => setSlow(state.slow));
  const { pick: pickFile, input: pickerInput } = useVideoPicker('upload-row-file-input');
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

  // The line is judged once a second while bytes are on their way
  const sending = uploadProgress?.state === 'uploading' && (uploadProgress.phase ?? 'sending') === 'sending';
  useEffect(() => {
    if (!sending) return;
    const timer = setInterval(() => lineRef.current?.tick(Date.now(), true), 1000);
    return () => clearInterval(timer);
  }, [sending]);

  // While this page holds the upload it says so (resume-store.ts); once it is left, the upload may be listed again
  const holding = uploadProgress?.state === 'uploading' || uploadProgress?.state === 'paused';
  const holdingChannel = activeChannel?.id;
  useEffect(() => {
    if (!holding || !selectedFile || !holdingChannel) return;
    const say = (sendingAt: number) => updateRemembered(selectedFile, holdingChannel, { sendingAt });
    const beat = setInterval(() => say(Date.now()), SENDING_BEAT_MS);
    const leave = () => say(0);
    window.addEventListener('pagehide', leave);
    return () => {
      clearInterval(beat);
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [holding, selectedFile, holdingChannel]);
  useEffect(() => () => {
    startRef.current?.abort();
    // Leaving the page pauses: the server keeps what it has
    void tusUploadRef.current?.abort();
  }, []);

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
    const [over] = await filesOverLimits([file], uploadLimits);
    if (selection !== selectionRef.current) {
      logger.debug('[VideoUpload] A newer file was picked while this one was measured; dropped', { name: file.name });
      return;
    }
    if (over) {
      const line = t.uploadStatus.line;
      onError(over.reason === 'long' ? `${line.long} ${line.longDo}` : `${line.large} ${line.largeDo}`);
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
  }, [onError, validateFile, resumeTitle, resumeTitles, resumeVideoId, activeChannel, uploadLimits, t]);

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
    if (error instanceof LeftBehind) return;
    if (error instanceof UploadStopped) {
      const reason = error.reason === 'file' ? 'gone' : error.reason;
      setUploadProgress(prev => ({ percentage: prev?.percentage || 0, state: 'error', stop: { reason } }));
      return;
    }
    const e = (error ?? {}) as { message?: string; status?: number; serverRef?: string; refusal?: boolean; stop?: UploadStop };
    // The row says the reason and what to do; no error of ours
    if (e.stop) {
      const { stop } = e;
      setUploadProgress(prev => ({ percentage: prev?.percentage || 0, state: 'error', stop }));
      return;
    }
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

  /**
   * A call that must not fail because of the internet: asked again, with growing waits, until the server
   * answers. The row says what it waits for.
   */
  const untilAnswered = async <T,>(call: () => Promise<ApiResult<T>>, signal: AbortSignal): Promise<ApiResult<T>> => {
    for (let tries = 1; ; tries++) {
      const answer = await call();
      if (signal.aborted) throw new LeftBehind();
      const signedOut = answer.code === SIGNED_OUT_CODE;
      if (answer.success || (!signedOut && (answer.code || !isTransientStatus(answer.status)))) return answer;
      setUploadProgress(prev => ({ percentage: prev?.percentage ?? 0, state: 'uploading', phase: signedOut ? 'signin' : 'waiting' }));
      await waitForRetry(Math.max(1000, retryWaitMs(tries)), signal);
      if (signal.aborted) throw new LeftBehind();
    }
  };

  const uploadVideo = async (chosen?: File) => {
    const file = chosen ?? selectedFile;
    if (!file) return;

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

    startRef.current?.abort();
    const start = new AbortController();
    startRef.current = start;
    const { signal } = start;
    try {
      termsRefusedRef.current = false;
      // Step 1: Initiate upload and get TUS configuration
      setUploadProgress(prev => ({ percentage: prev?.percentage ?? 0, state: 'uploading' }));
      onProgress(1);

      const tagsString = tags.tags.join(',');
      const endpoint = tusEndpointFor(getApiUrl());

      // The same file picked again after a reload or a crash resumes its
      // video (same Bunny upload, at its offset) instead of a new one.
      let videoId = '';
      let tusSessionId = '';
      let uploadUrl: string | undefined;
      let pieces: { minChunkSize?: number } = {};
      const fingerprint = await tryFileFingerprint(file);
      const toSend = { name: file.name, size: file.size, hash: fingerprint?.hash };
      // A studio Re-upload targets its video; otherwise the same file picked
      // again resumes the video it was being uploaded into.
      const targetVideoId = resumeVideoId || findRememberedUpload(file, channelId)?.videoId;
      if (targetVideoId) {
        // Never a second video because the first one could not be asked for: this waits for an answer too
        const asked = await untilAnswered<ReauthoriseResult>(async () => {
          try {
            const authorization = await fetchUploadAuthorization();
            if (!authorization) return { success: false, code: SIGNED_OUT_CODE };
            return { success: true, result: await requestUploadResume(getApiUrl(), targetVideoId, { Authorization: authorization, channelId }) };
          } catch (error) {
            logger.warn('[VideoUpload] Resume check failed; it is asked again', { videoId: targetVideoId, error });
            return { success: false };
          }
        }, signal);
        const resumed = asked.result;
        if (resumed?.kind === 'grant') {
          videoId = targetVideoId;
          tusSessionId = resumed.tusSessionId;
          uploadUrl = grantedUploadUrl(endpoint, resumed, toSend);
          pieces = resumed;
          thumbnailUrlRef.current = '';
          rememberUpload(file, channelId, videoId, undefined, undefined, { ...(fingerprint ? { hash: fingerprint.hash } : {}), sendingAt: Date.now(), uploadUrl, ...(uploadUrl ? {} : { savedBytes: 0 }), finishBy: resumed.finishBy });
        } else if (resumeVideoId) {
          // The user asked for this video: say why, never create another one.
          if (resumed?.kind === 'completed') throw new Error(t.upload.reuploadAlreadyDone);
          throw new Error(resumed?.kind === 'gone' ? resumed.message : VIDEO_UPLOAD_ERRORS.UPLOAD_FAILED);
        } else if (resumed?.kind === 'completed' && !uploadAgainRef.current) {
          // Already uploaded (the pick-time check had not answered yet): no second video unless asked
          setUploadProgress(null);
          onProgress(0);
          setAlreadyUploaded({ videoId: targetVideoId });
          return;
        } else {
          forgetUpload(file, channelId);
        }
      }

      if (!videoId) {
        uploadStepRef.current = 'initiate';
        // Same file again (another tab or browser, storage cleared): the server
        // reuses its unfinished video and hands back its upload at the offset
        const details = {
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
            fileSize: file.size,
            // The length read on the page when the tier limits it, so the server checks it too
            ...(measuredSeconds(file) ? { durationSeconds: measuredSeconds(file) } : {}),
            mimeType: videoMimeTypeOf(file),
            thumbnail: selectedThumbnail ? {
              type: selectedThumbnail.type,
              data: selectedThumbnail.data,
              position: selectedThumbnail.position,
              filename: selectedThumbnail.filename,
              ...(selectedThumbnail.video ? { video: selectedThumbnail.video } : {}),
            } : undefined,
            ...(fingerprint ? { fingerprint } : {}),
          } satisfies Parameters<typeof initiateVideoUpload>[0];
        // With the fingerprint the same request always answers the same video, so it can be asked again
        const initiateResult = fingerprint
          ? await untilAnswered(() => initiateVideoUpload(details, channelId), signal)
          : await initiateVideoUpload(details, channelId);
        if (signal.aborted) throw new LeftBehind();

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
            const stop = stopOfRefusal(initiateResult);
            throw Object.assign(new Error(refusal), stop ? { stop } : { refusal: true });
          }
          throw Object.assign(new Error(initiateResult.error || VIDEO_UPLOAD_ERRORS.UPLOAD_FAILED), { status: initiateResult.status, serverRef: initiateResult.serverRef });
        }

        const { videoId: newVideoId, tusSessionId: newSessionId, authToken, thumbnailUrl: returnedThumbnailUrl } = initiateResult.result;
        videoId = newVideoId;
        tusSessionId = newSessionId || '';
        uploadUrl = initiatedUploadUrl(endpoint, initiateResult.result, toSend);
        pieces = initiateResult.result;
        if (initiateResult.result.reused) logger.info('[VideoUpload] Reusing the unfinished upload of this file', { videoId, resumable: !!uploadUrl });
        thumbnailUrlRef.current = returnedThumbnailUrl || '';

        if (!newSessionId) {
          throw new Error(t.upload.sessionMissing);
        }

        if (!authToken) {
          throw new Error(t.upload.authTokenMissing);
        }
        rememberUpload(file, channelId, videoId, undefined, undefined, {
          hash: fingerprint?.hash, title: details.title, sendingAt: Date.now(), finishBy: initiateResult.result.finishBy,
          ...(uploadUrl ? { uploadUrl } : {}),
        });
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
      // Transient failures (deploys, KV/Bunny hiccups, network) are retried at
      // the server's offset, with a fresh token on every request; a lost
      // session re-authorises the same video (see resilient-tus.ts).
      const upload = new ResilientUpload({
        file: file,
        endpoint,
        videoId,
        tusSessionId,
        uploadUrl,
        fileHash: fingerprint?.hash,
        minChunkSize: pieces.minChunkSize,
        metadata: {
          filename: file.name,
          filetype: videoMimeTypeOf(file),
        },
        getAuthorization: fetchUploadAuthorization,
        line: lineRef.current ?? undefined,
        reauthorise: async (vid) => requestUploadResume(getApiUrl(), vid, await getClientAuthHeaders()),
        reportFailure: async (vid, reason) => reportUploadFailure(getApiUrl(), vid, await getClientAuthHeaders(), reason),
        onState: (phase) => setUploadProgress(prev => (prev?.state === 'uploading' ? { ...prev, phase } : prev)),
        onTimeLeft: (timeLeft) => setUploadProgress(prev => (prev?.state === 'uploading' ? { ...prev, timeLeft } : prev)),
        onGoingOn: (bytes) => {
          const from = Math.floor((bytes / file.size) * 100);
          setUploadProgress(prev => (prev?.state === 'uploading' ? { ...prev, goingOnFrom: from > 0 ? from : undefined } : prev));
        },
        onSaved: (savedBytes) => updateRemembered(file, channelId, { savedBytes, sendingAt: Date.now() }),
        onUploadUrl: (url) => updateRemembered(file, channelId, { uploadUrl: url, sendingAt: Date.now() }),
        onError: (error) => {
          reportFailure(error, 'tus');
        },
        onProgress: (bytesUploaded, bytesTotal) => {
          const percentage = (bytesUploaded / bytesTotal) * 100;
          setUploadProgress(prev => (prev?.state === 'uploading' || !prev
            ? { ...prev, percentage, state: 'uploading', goingOnFrom: prev?.goingOnFrom !== undefined && Math.floor(percentage) <= prev.goingOnFrom ? prev.goingOnFrom : undefined }
            : prev));
          onProgress(Math.min(99, Math.max(1, Math.floor(percentage))));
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
          setUploadProgress({ percentage: 100, state: 'processing' });
          onProgress(99);

          // Step 3: Complete upload
          uploadStepRef.current = 'complete';
          const completeResult = await untilAnswered(() => completeVideoUpload(videoId, channelId, file.size), signal);
          updateRemembered(file, channelId, { finished: true, sendingAt: 0 });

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
              const scheduleResult = await untilAnswered(() => scheduleUploadedVideo(
                videoId,
                scheduleData.scheduledPublishDate,
                scheduleData.timezone,
                scheduleData.notifyOnPublish,
                channelId
              ), signal);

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
                const said = refusal ?? uploadErrorMessage(t.errors.genericError, reportUploadError('schedule', scheduleResult?.error || 'Scheduling failed', { flow: 'single', videoId, ...(file ? { file: file } : {}) }), lang);
                setScheduleError(t.upload.scheduleFailed.replace('{error}', said));
              }
            } catch (schedError) {
              if (schedError instanceof LeftBehind) throw schedError;
              const ref = reportUploadError('schedule', schedError, { flow: 'single', videoId, ...(file ? { file: file } : {}) });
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
    // Before the transfer began (waiting for the server's answer) the start itself is what is paused
    if (!tusUploadRef.current) startRef.current?.abort();
    void tusUploadRef.current?.abort();
    setUploadProgress(prev => prev ? { percentage: prev.percentage, state: 'paused' } : null);
  };

  const goOn = () => {
    setUploadProgress(prev => ({ percentage: prev?.percentage ?? 0, state: 'uploading' }));
    // The same upload into the same video; only when there is none yet does it begin with its first request
    if (tusUploadRef.current && !startRef.current?.signal.aborted) void tusUploadRef.current.start();
    else void uploadVideo();
  };

  const cancelUpload = () => {
    startRef.current?.abort();
    if (tusUploadRef.current) {
      void tusUploadRef.current.abort(true); // Remove fingerprint
      tusUploadRef.current = null;
    }
    if (selectedFile && activeChannel) forgetUpload(selectedFile, activeChannel.id);
    resetForm();
  };

  /** Another file for the row: a smaller or shorter one, or the same one again when it was no longer on the device. */
  const chooseAgain = async (file: File) => {
    const reason = uploadProgress?.stop?.reason;
    if (reason !== 'gone' || !selectedFile || !activeChannel) {
      cancelUpload();
      await handleFileSelection(file);
      return;
    }
    const remembered = findRememberedUpload(selectedFile, activeChannel.id);
    const upload = { ...remembered, videoId: videoIdRef.current, channelId: activeChannel.id, savedAt: Date.now(), name: selectedFile.name, size: selectedFile.size, lastModified: selectedFile.lastModified };
    if (!(await isSameFile(file, upload))) {
      onError(t.uploadStatus.line.otherFile);
      return;
    }
    forgetUpload(selectedFile, activeChannel.id);
    rememberUpload(file, activeChannel.id, upload.videoId, undefined, undefined, { ...(remembered?.hash ? { hash: remembered.hash } : {}), ...(remembered?.uploadUrl ? { uploadUrl: remembered.uploadUrl } : {}) });
    tusUploadRef.current = null;
    setSelectedFile(file);
    await uploadVideo(file);
  };

  const onRowAction = (action: RowAction) => {
    switch (action) {
      case 'pause': return pauseUpload();
      case 'resume': case 'again': return goOn();
      case 'cancel': case 'remove': return cancelUpload();
      case 'choose': return pickFile((file) => void chooseAgain(file));
      case 'signIn': return onSignIn?.();
      case 'terms': return onReadTerms?.();
    }
  };

  // The Terms were accepted on this page: the upload they refused starts, once per acceptance
  const retryRef = useRef(goOn);
  retryRef.current = goOn;
  useEffect(() => {
    if (!termsAccepted || !termsRefusedRef.current) return;
    retryRef.current();
  }, [termsAccepted]);

  const resetForm = () => {
    startRef.current?.abort();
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
          <div className="mb-6" data-testid="upload-progress" data-state={uploadProgress.state} data-percent={Math.floor(uploadProgress.percentage)}>
            {pickerInput}
            <UploadRow
              title={primaryText({ en: metadata.titleEn, ar: metadata.titleAr }) || selectedFile.name}
              view={rowView(t, lang, {
                status: ROW_STATUS[uploadProgress.state], progress: uploadProgress.percentage, phase: uploadProgress.phase, timeLeft: uploadProgress.timeLeft,
                goingOnFrom: uploadProgress.goingOnFrom, stop: uploadProgress.stop, error: uploadProgress.error, slow,
              })}
              testId="upload"
              onAction={onRowAction}
            />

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
                onClick={() => void uploadVideo()}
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
          ) : uploadProgress.state !== 'complete' ? null : (
            <button
              type="button"
              onClick={resetForm}
              data-testid="upload-close-form"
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
