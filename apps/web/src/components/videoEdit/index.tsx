'use client';
import { CommentApprovalNote } from '@/components/comments-shared/CommentApprovalNote';
import { BilingualPair } from '@/components/bulkEdit/BilingualPair';
import { apiTranslator } from '@/components/translate/InlineTranslatorRegistrar';
import { OptionCard } from '@/components/ui/OptionCard';
import { inputClass } from '@/components/bulkEdit/RenameFields';
import { TagField } from '@/components/tags/TagField';
import { commitTags, tagProblem, type TagFieldValue } from '@/lib/tags/field';
import { logger } from '@/lib/logger-client';
import { getTranslations } from '@/lib/i18n';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { FileText, Edit3, ArrowLeft } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { useCreatorTermsPrompt } from '@/components/legal/useCreatorTermsPrompt';
import { PageSave } from '@/components/common/PageSave';
import { Button } from '@/components/ui/button';
import { useLeaveGuard } from '@/hooks/useLeaveGuard';
import { captionTitleText } from '@/lib/caption-title-text';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { VideoObject } from '@/interfaces';
import { fillTemplate, tagFieldTranslations, hasOnlyPlaceholderTitles, languageFields, placeholderTitleSnapshot, CHAPTER_TITLE_MAX, longerThan, TITLE_TOO_LONG, VIDEO_TITLE_TOO_LONG, type CaptionTitleStatus, type UserFeatures, type VideoCommentSettings as CommentSettings, type VideoCategory } from '@al-ummah/shared-types';
import { updateVideo } from '@/lib/api/videos';
import { getChannelForOwner } from '@/lib/api/channels';
import { getChapters, updateChapters, type Chapter } from '@/lib/api/chapters';
import { collaborationTexts } from '@/components/collaborations/strings';
import { CollaboratorsField } from '@/components/collaborations/CollaboratorsField';
import { useCollaborators } from '@/hooks/useCollaborators';
import { collaborationErrorText } from '@/lib/collaborations/api';
import { CategorySelector } from '@/components/videoUpload/CategorySelector';
import { getInitialEditMetadata, haveTagsChanged } from './edit-metadata';
import { applySuggestion, formText, newDraftKey, pickCategory, type CategoryFormState, type CategorySuggestionView } from '@/lib/category-suggestion/form';
import { getCategorySuggestion } from '@/lib/api/category-suggestion-client';
import { useCategorySuggestion } from '@/hooks/useCategorySuggestion';
import { useFeatures } from '@/hooks/useFeatures';
import { CustomVideoPlayer, type CustomVideoPlayerProps } from '@/components/VideoPlayer';
import { startsPortrait } from '@/components/VideoPagePlayer/interface';
import VideoPreview from '@/components/videoPreview/index';
import VideoPreviewRTL from '@/components/videoPreview/rtl/index';
import ThumbnailSelector from './ThumbnailSelector';
import AudioTracksPanel from './audio/AudioTracksPanel';
import { CaptionTitleSuggestion } from './CaptionTitleSuggestion';
import SubtitleUploadSection from './SubtitleUploadSection';
import ChapterEditor, { type ChapterEditorHandle } from './ChapterEditor';
import ChapterUpload from './ChapterUpload';
import { HeldForPremiere } from './HeldForPremiere';
import type { EditorFirstData } from '@/lib/studio/editor-first-data';
import { KidsCheckNotice } from './KidsCheckNotice';
import ScheduleSection from './ScheduleSection';
import { VideoFormatChoice, formatChoiceOf, type VideoFormatChoiceValue } from '@/components/videoFormat/VideoFormatChoice';
import { apiErrorMessage } from '@/lib/brand';

interface VideoEditProps {
  video: VideoObject;
  userId: string;
  channelId: string;
  /** Optional channel-level `defaultAllowDownloads` when known by parent (used when `video.allowDownloads` is omitted) */
  channelDefaultAllowDownloads?: boolean;
  onSave?: (updatedVideo: VideoObject) => void;
  onCancel?: () => void;
  className?: string;
  children?: React.ReactNode;
  studio?: {
    previewSources: CustomVideoPlayerProps['sources'];
    titleStatus: CaptionTitleStatus | undefined;
    /** What is on for this channel and what stands above the preview, read with the page: nothing moves the preview later */
    features?: UserFeatures;
    firstData?: EditorFirstData;
    playlistAction: React.ReactNode;
    processingNotice?: React.ReactNode;
    onReviewChange: (ready: boolean) => void;
  };
}

type EditFormData = {
  titleEn: string;
  titleAr: string;
  descriptionEn: string;
  descriptionAr: string;
  tags: string[];
  category: VideoCategory | '';
  language: 'en' | 'ar' | 'both';
  isPublic: boolean;
  /** Not public but open to anyone with the link (D-SEO-5); only with isPublic false */
  isUnlisted: boolean;
  thumbnailUrl: string;
  commentSettings: CommentSettings;
  allowDownloads: boolean;
  format: VideoFormatChoiceValue;
};

const TAGS_INPUT = 'video-edit-tags';
const COMMENT_SETTING_OPTIONS: CommentSettings[] = ['on', 'held', 'off'];

function initialCommentSettings(video: { commentSettings?: unknown }): CommentSettings {
  return video.commentSettings === 'held' || video.commentSettings === 'off' ? video.commentSettings : 'on';
}

export default function VideoEdit({
  video,
  // userId is passed by parent but not used (authentication via JWT)
  channelId,
  channelDefaultAllowDownloads,
  onSave,
  onCancel,
  className = '',
  children,
  studio,
}: VideoEditProps) {
  const { t, lang, isRTL } = useLanguage();
  // Each en/ar box asks in its own language (#2579): the Arabic title box
  // shows an Arabic placeholder even when the page is in English.
  const boxText = (box: 'en' | 'ar') => (box === lang ? t : getTranslations(box)).video;
  const { confirm: confirmDiscard, dialog: discardDialog } = useConfirm();
  const [isSaving, setIsSaving] = useState(false);
  const [detailsChanged, setDetailsChanged] = useState(false);
  // Open chapter edits are saved by the page's one Save, with the rest
  const [chaptersChanged, setChaptersChanged] = useState(false);
  const chapterEditor = useRef<ChapterEditorHandle>(null);
  const browserFeatures = useFeatures(video.channelId || channelId || null);
  const channelFeatures = browserFeatures.ready ? browserFeatures.features : studio?.features ?? browserFeatures.features;
  const collabOn = channelFeatures.collaborations && !!studio;
  const collab = useCollaborators({ itemId: video.id, channelId: video.channelId || channelId || '', enabled: collabOn, lang, first: studio?.firstData?.collaborators });
  const hasUnsavedChanges = detailsChanged || chaptersChanged || collab.dirty;
  const acceptedSuggestion = useRef(false);
  const suggestionText = captionTitleText(lang);
  const allowLeaving = useRef(false);
  const discardMessage = t.video.unsavedChangesMessage ?? t.confirmDialog?.unsavedLeaveBody ?? '';
  const leaveDialog = useLeaveGuard(!!studio && hasUnsavedChanges, discardMessage, allowLeaving);
  const [error, setError] = useState<string | null>(null);
  const terms = useCreatorTermsPrompt(() => handleSave());
  const [success, setSuccess] = useState<string | null>(null);
  // Saves so far: each may change the kids check
  const [savedCount, setSavedCount] = useState(0);
  // Text in the tag box that is not a tag yet
  const [tagDraft, setTagDraft] = useState('');
  const [chapterMode, setChapterMode] = useState<'none' | 'manual' | 'upload'>('none');
  const [chapters, setChapters] = useState<Chapter[]>([]);

  // Tags and category come from the stored video so editing never drops them
  const initialMetadata = getInitialEditMetadata(video);
  const [loadedChannelDefaultDownloads, setLoadedChannelDefaultDownloads] = useState<boolean | undefined>(channelDefaultAllowDownloads);
  const [allowDownloadsDirty, setAllowDownloadsDirty] = useState(false);

  const effectiveInitialAllowDownloads =
    typeof video.allowDownloads === 'boolean'
      ? video.allowDownloads
      : (loadedChannelDefaultDownloads ?? channelDefaultAllowDownloads ?? true);

  const [formData, setFormData] = useState<EditFormData>({
    titleEn: languageFields(video.title, video.titleLocalized).en,
    titleAr: video.titleLocalized?.ar || '',
    descriptionEn: languageFields(video.description, video.descriptionLocalized).en,
    descriptionAr: video.descriptionLocalized?.ar || '',
    tags: initialMetadata.tags,
    category: initialMetadata.category,
    language: 'both',
    isPublic: video.isPublic !== false,
    isUnlisted: video.isPublic === false && video.isUnlisted === true,
    thumbnailUrl: video.thumbnailUrl,
    commentSettings: initialCommentSettings(video as { commentSettings?: unknown }),
    allowDownloads: effectiveInitialAllowDownloads,
    format: formatChoiceOf(video),
  });

  // A link to one section (Studio's Needs attention chips: #video-edit-thumbnail, #video-edit-subtitles)
  // lands on it: the form renders after the client navigation, so the browser's own jump has passed
  useEffect(() => {
    const target = window.location.hash.slice(1);
    if (target.startsWith('video-edit-')) document.getElementById(target)?.scrollIntoView({ block: 'start' });
  }, []);

  // Load existing chapters so the editor starts from the saved state
  useEffect(() => {
    let cancelled = false;
    getChapters(video.id)
      .then((result) => {
        const loaded = result?.success ? (result.chapters?.chapters || result.result?.chapters) : undefined;
        if (!cancelled && loaded && loaded.length > 0) {
          setChapters(loaded);
        }
      })
      .catch((err) => {
        logger.warn('[VideoEdit] Failed to load chapters', { videoId: video.id, error: err });
      });
    return () => {
      cancelled = true;
    };
  }, [video.id]);

  // Category: an AI-set category is shown as a suggestion until the owner keeps or changes it;
  // new text re-asks the AI unless a person chose the category
  const [categoryState, setCategoryState] = useState<CategoryFormState>(() => ({
    category: initialMetadata.category || undefined,
    aiApplied: !!initialMetadata.category && video.categorySource === 'ai',
    touched: !!initialMetadata.category && video.categorySource !== 'ai',
  }));
  const [categoryDraftKey] = useState(() => newDraftKey('edit'));
  const [storedSuggestion, setStoredSuggestion] = useState<CategorySuggestionView | null>(studio?.firstData?.categorySuggestion ?? null);
  // Hidden when off: no AI category hint unless features.aiCategorySuggest is on;
  // offline downloads toggle hidden unless features.offlineDownloads is on (E14-S5)
  const aiCategoryOn = channelFeatures.aiCategorySuggest;
  const offlineDownloadsOn = channelFeatures.offlineDownloads;
  const effectiveChannelId = video.channelId || channelId;

  // When a video has no explicit `allowDownloads` override, fetch the channel's `defaultAllowDownloads`
  // so Studio displays the true effective state and never silently pins `true` on unrelated edits.
  useEffect(() => {
    setAllowDownloadsDirty(false);
  }, [video.id]);

  useEffect(() => {
    if (channelDefaultAllowDownloads !== undefined) {
      setLoadedChannelDefaultDownloads(channelDefaultAllowDownloads);
      return;
    }
    if (!offlineDownloadsOn || typeof video.allowDownloads === 'boolean' || !effectiveChannelId) return;
    let cancelled = false;
    getChannelForOwner(effectiveChannelId)
      .then((ch) => {
        if (!cancelled && ch) {
          setLoadedChannelDefaultDownloads((ch as { defaultAllowDownloads?: boolean }).defaultAllowDownloads !== false);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [offlineDownloadsOn, video.allowDownloads, effectiveChannelId, channelDefaultAllowDownloads]);

  useEffect(() => {
    if (allowDownloadsDirty) return;
    setFormData((prev) => (prev.allowDownloads === effectiveInitialAllowDownloads ? prev : { ...prev, allowDownloads: effectiveInitialAllowDownloads }));
  }, [allowDownloadsDirty, effectiveInitialAllowDownloads]);
  useEffect(() => {
    if (!aiCategoryOn) return;
    let cancelled = false;
    getCategorySuggestion({ videoId: video.id })
      .then((s) => { if (!cancelled) setStoredSuggestion(s); })
      .catch((err) => logger.warn('[VideoEdit] Category suggestion not loaded', { videoId: video.id, error: err instanceof Error ? err.message : String(err) }));
    return () => { cancelled = true; };
  }, [video.id, aiCategoryOn]);
  const initialText = useMemo(
    () => JSON.stringify(formText({ titleEn: languageFields(video.title, video.titleLocalized).en, titleAr: video.titleLocalized?.ar || '', descriptionEn: languageFields(video.description, video.descriptionLocalized).en, descriptionAr: video.descriptionLocalized?.ar || '', tags: initialMetadata.tags })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [video.id],
  );
  const categoryText = useMemo(
    () => formText({ titleEn: formData.titleEn, titleAr: formData.titleAr, descriptionEn: formData.descriptionEn, descriptionAr: formData.descriptionAr, tags: formData.tags }),
    [formData.titleEn, formData.titleAr, formData.descriptionEn, formData.descriptionAr, formData.tags],
  );
  const textChanged = JSON.stringify(categoryText) !== initialText;
  const { suggestion: liveSuggestion, loading: categorySuggesting } = useCategorySuggestion({
    draftKey: categoryDraftKey,
    text: categoryText,
    enabled: aiCategoryOn && textChanged && !categoryState.touched,
    channelId: video.channelId || channelId,
  });
  const categorySuggestion = aiCategoryOn ? ((textChanged ? liveSuggestion : null) ?? storedSuggestion) : null;
  useEffect(() => {
    setCategoryState((prev) => applySuggestion(prev, categorySuggestion));
  }, [categorySuggestion]);
  useEffect(() => {
    setFormData((prev) => (prev.category === (categoryState.category ?? '') ? prev : { ...prev, category: categoryState.category ?? '' }));
  }, [categoryState.category]);
  // Keeping an AI-set category is a change worth saving (it becomes the owner's)
  const confirmsAiCategory = video.categorySource === 'ai' && categoryState.touched && !!categoryState.category;

  const allowDownloadsChanged =
    offlineDownloadsOn && allowDownloadsDirty && formData.allowDownloads !== effectiveInitialAllowDownloads;

  // Track changes
  useEffect(() => {
    const original = getInitialEditMetadata(video);
    const hasChanges =
      formData.titleEn !== languageFields(video.title, video.titleLocalized).en ||
      formData.titleAr !== (video.titleLocalized?.ar || '') ||
      formData.descriptionEn !== languageFields(video.description, video.descriptionLocalized).en ||
      formData.descriptionAr !== (video.descriptionLocalized?.ar || '') ||
      formData.thumbnailUrl !== video.thumbnailUrl ||
      formData.isPublic !== (video.isPublic !== false) ||
      formData.isUnlisted !== (video.isPublic === false && video.isUnlisted === true) ||
      formData.commentSettings !== initialCommentSettings(video as { commentSettings?: unknown }) ||
      allowDownloadsChanged ||
      formData.category !== original.category ||
      formData.format !== formatChoiceOf(video) ||
      confirmsAiCategory ||
      haveTagsChanged(original.tags, formData.tags) ||
      tagDraft.trim() !== '';

    setDetailsChanged(hasChanges);
  }, [formData, tagDraft, video, confirmsAiCategory, allowDownloadsChanged]);

  const handleInputChange = (field: keyof EditFormData, value: string | boolean) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    setError(null);
    setSuccess(null);
  };

  /** The premiere this video waits for (wiki E17 §5.4) */
  const held = video.premiereHold?.streamId;

  /** Public, unlisted (link only, never listed) or private (D-SEO-5) */
  const setVisibility = (visibility: 'public' | 'unlisted' | 'private') => {
    setFormData((prev) => ({ ...prev, isPublic: visibility === 'public', isUnlisted: visibility === 'unlisted' }));
    setError(null);
    setSuccess(null);
  };

  const setTags = (next: TagFieldValue) => {
    setFormData((prev) => ({ ...prev, tags: next.tags }));
    setTagDraft(next.draft);
    setError(null);
    setSuccess(null);
  };

  const closeChapters = () => {
    setChapterMode('none');
    setChaptersChanged(false);
  };

  const handleSave = async () => {
    terms.clear();
    setError(null);
    setSuccess(null);

    // Validation
    if (!formData.titleEn.trim() && !formData.titleAr.trim()) {
      setError(t.validation.required);
      return;
    }

    // Text still in the tag box is saved as tags too; what can't be one stops the save with its reason
    const tags = commitTags({ tags: formData.tags, draft: tagDraft });
    if (tagDraft) setTags(tags);
    if (tagProblem(tags)) {
      setError(tagFieldTranslations(lang).notAdded);
      document.getElementById(TAGS_INPUT)?.focus();
      return;
    }

    const editedChapters = chaptersChanged ? (chapterEditor.current?.take() ?? null) : null;
    if (chaptersChanged && !editedChapters) return;

    setIsSaving(true);

    try {
      if (editedChapters) {
        const saved = await updateChapters(video.id, editedChapters, 'manual');
        if (!saved?.success) {
          logger.error('[VideoEdit] Chapters not saved', { videoId: video.id, error: saved?.error });
          setError(t.errors.genericError);
          return;
        }
        setChapters(editedChapters);
        closeChapters();
        if (!detailsChanged && !collab.dirty) {
          setSuccess(t.video.updateSuccess ?? null);
          return;
        }
      }

      if (collab.dirty) {
        // A channel that can't be invited stays marked in the field; the rest is saved
        let allInvited: boolean;
        try {
          allInvited = await collab.save();
        } catch (err) {
          logger.warn('[VideoEdit] Collaborators not saved', { videoId: video.id, error: err });
          setError(collaborationErrorText(err, lang));
          return;
        }
        if (!allInvited) {
          setError(collaborationTexts(lang).notInvited);
          requestAnimationFrame(() => document.querySelector('[data-testid=collab-row][data-state=refused]')?.scrollIntoView({ block: 'center' }));
        }
        if (!detailsChanged) {
          if (allInvited) setSuccess(t.video.updateSuccess ?? null);
          return;
        }
      }

      const updateData = {
        ...(acceptedSuggestion.current ? { expectedPlaceholderTitle: placeholderTitleSnapshot(video) } : {}),
        titleLocalized: {
          en: formData.titleEn,
          ar: formData.titleAr,
        },
        descriptionLocalized: {
          en: formData.descriptionEn,
          ar: formData.descriptionAr,
        },
        ...(formData.thumbnailUrl !== video.thumbnailUrl ? { thumbnailUrl: formData.thumbnailUrl } : {}),
        // Waiting for its premiere: the server refuses any visibility with it
        ...(held ? {} : {
          isPublic: formData.isPublic,
          isUnlisted: !formData.isPublic && formData.isUnlisted,
          visibility: formData.isPublic ? 'public' : formData.isUnlisted ? 'unlisted' : 'private',
        }),
        // Only when changed: an older video may hold tags the rules refuse now
        ...(haveTagsChanged(getInitialEditMetadata(video).tags, tags.tags) ? { tags: tags.tags } : {}),
        // null clears a previously set category
        category: formData.category || null,
        commentSettings: formData.commentSettings,
        ...(allowDownloadsChanged ? { allowDownloads: formData.allowDownloads } : {}),
        // Uploader's Short / video choice; 'auto' clears it
        format: formData.format,
      };

      const result = await updateVideo(video.id, updateData, { channelId: video.channelId || channelId });

      if (result?.success && result.result?.video) {
        allowLeaving.current = true;
        acceptedSuggestion.current = false;
        setSuccess(t.video.updateSuccess ?? null);
        setAllowDownloadsDirty(false);
        setDetailsChanged(false);
        setSavedCount((n) => n + 1);
        onSave?.(result.result.video);
      } else if (result?.code === 'terms_required') {
        setError(t.creator.termsRequired);
        terms.refused();
      } else {
        logger.error('[VideoEdit] Update failed', { videoId: video.id, error: result?.error });
        setError(
          (result?.code === VIDEO_TITLE_TOO_LONG ? apiErrorMessage(VIDEO_TITLE_TOO_LONG, 400, lang)
            : result?.code === 'title_changed' ? suggestionText.changed
            : result?.code === 'thumbnail_shape' ? t.video.thumbnailWrongShape
            : result?.code === 'thumbnail_unreadable' || result?.code === 'thumbnail_host' ? t.video.thumbnailUnreadable
            : t.video.updateFailed) ?? null
        );
      }
    } catch (err) {
      logger.error('Error saving video:', err);
      setError(t.errors.genericError);
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = async () => {
    if (hasUnsavedChanges) {
      const discard = await confirmDiscard({
        title: t.video.discardChanges ?? t.confirmDialog.leaveTitle,
        description: discardMessage,
        confirmLabel: t.video.discardChanges ?? t.confirmDialog.leave,
        cancelLabel: t.confirmDialog.stay,
        testId: 'video-edit-discard',
      });
      if (!discard) return;
    }
    allowLeaving.current = true;
    onCancel?.();
  };

  const VideoPreviewComponent = isRTL ? VideoPreviewRTL : VideoPreview;
  const preview = (
    <div data-testid="video-edit-preview">
      <h3 className="mb-3 text-lg font-semibold">{t.video.videoPreview}</h3>
      {studio ? (
        studio.previewSources.length > 0 ? (
          <div className="max-w-2xl overflow-hidden rounded-lg">
            <CustomVideoPlayer
              videoId={video.id}
              sources={studio.previewSources}
              poster={video.thumbnailUrl}
              lang={lang}
              initialPortrait={startsPortrait(video)}
              enableAnalytics={false}
              enableWebSocket={false}
              enableWatchProgress={false}
            />
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            {video.studioStatus === 'processing' ? t.video.processingTitle : t.video.videoUnavailableTitle}
          </p>
        )
      ) : (
        <VideoPreviewComponent
          videoUrl={video.videoUrl}
          posterUrl={video.thumbnailUrl}
          className="max-w-2xl aspect-video"
        />
      )}
    </div>
  );
  const feedback = (
    <>
      {error && (
        <div role="alert" data-testid="video-edit-error" data-code={terms.needed ? 'terms_required' : undefined} className="flex flex-wrap items-center gap-2 text-sm text-[var(--fanous-color-error-text)]">
          <span>{error}</span>
          {terms.reviewLink('video-edit-review-terms')}
        </div>
      )}
      {success && <div role="status" data-testid="video-edit-success" className="text-sm text-[var(--fanous-color-text-primary)]">{success}</div>}
    </>
  );
  const unsaved = hasUnsavedChanges && (
    <span role="status" data-testid="video-edit-unsaved" className="text-sm font-medium text-[var(--fanous-color-text-secondary)]">
      {t.video.unsavedChanges}
    </span>
  );

  return (
    <div data-testid="video-edit-form" className={`video-edit-form ${studio ? 'text-foreground' : 'rounded-lg bg-white shadow-lg dark:bg-gray-900'} ${className}`}>
      {discardDialog}
      {leaveDialog}
      {terms.dialog}
      {studio ? (
        <Button type="button" onClick={handleCancel} disabled={isSaving} variant="ghost" className="-ms-3 min-h-11!" data-testid="video-edit-cancel">
          <ArrowLeft aria-hidden="true" className="rtl:rotate-180" />
          {t.studio.editor.back}
        </Button>
      ) : (
        <div className="flex items-center justify-between border-b p-6 dark:border-gray-700">
          <h2 className="text-2xl font-bold dark:text-white">{t.video.editVideoDetails}</h2>
          {unsaved}
        </div>
      )}
      <div className={studio ? 'space-y-6 pt-5' : 'space-y-6 p-6'}>
        {studio ? <h1 className="text-xl font-bold">{t.video.editVideoDetails}</h1> : preview}
        {studio?.processingNotice}

        {/* Titles and descriptions: English and Arabic side by side */}
        <div className="space-y-4" data-testid="video-edit-bilingual">
          <CaptionTitleSuggestion videoId={video.id} title={formData.titleEn} localized={{ ar: formData.titleAr }}
            {...(studio?.titleStatus ? { initialStatus: studio.titleStatus } : {})}
            {...(studio ? { onReviewChange: studio.onReviewChange } : {})}
            onAccept={({ ar, en }) => {
              if (!hasOnlyPlaceholderTitles(formData.titleEn, { ar: formData.titleAr })) return;
              acceptedSuggestion.current = true;
              setFormData((prev) => ({ ...prev, titleAr: ar ?? prev.titleAr, titleEn: en ?? prev.titleEn }));
              setError(null);
              setSuccess(null);
            }}
            renderFields={(suggestion) => (
              <BilingualPair
                legend={t.bulkEdit.rename.section}
                labels={{ en: t.video.titleEnglish ?? t.bulkEdit.rename.langEn, ar: t.video.titleArabic ?? t.bulkEdit.rename.langAr }}
                textOf={(lang) => (lang === 'en' ? formData.titleEn : formData.titleAr)}
                onTranslated={(lang, text) => handleInputChange(lang === 'en' ? 'titleEn' : 'titleAr', text)}
                field="title"
                firstTranslator={studio?.features?.inlineTranslate ? apiTranslator : undefined}
                videoId={video.id}
                idPrefix="video-edit-title"
                testId="video-edit-title-pair"
              >
                {(lang, { heading }) => (
                  <>
                    <input
                      type="text"
                      value={lang === 'en' ? formData.titleEn : formData.titleAr}
                      data-testid={`video-edit-title-${lang}`}
                      aria-labelledby={heading}
                      dir={lang === 'ar' ? 'rtl' : 'ltr'}
                      lang={lang}
                      onChange={(e) => handleInputChange(lang === 'en' ? 'titleEn' : 'titleAr', e.target.value)}
                      className={inputClass}
                      placeholder={lang === 'en' ? boxText('en').enterTitleEnglish : boxText('ar').enterTitleArabic}
                    />
                    {suggestion?.[lang] && (
                      <div className="rounded-md bg-muted px-3 py-2 text-sm">
                        <span className="block text-xs text-muted-foreground">{suggestionText.suggested}</span>
                        <p data-testid={`caption-title-suggestion-${lang}`} lang={lang} dir={lang === 'ar' ? 'rtl' : 'ltr'} className="break-words font-medium">{suggestion[lang]}</p>
                      </div>
                    )}
                  </>
                )}
              </BilingualPair>
            )}
          />
          <BilingualPair
            legend={t.bulkEdit.fields.description}
            labels={{ en: t.video.descriptionEnglish ?? t.bulkEdit.fields.descriptionEn, ar: t.video.descriptionArabic ?? t.bulkEdit.fields.descriptionAr }}
            textOf={(lang) => (lang === 'en' ? formData.descriptionEn : formData.descriptionAr)}
            onTranslated={(lang, text) => handleInputChange(lang === 'en' ? 'descriptionEn' : 'descriptionAr', text)}
            field="description"
            firstTranslator={studio?.features?.inlineTranslate ? apiTranslator : undefined}
            videoId={video.id}
            idPrefix="video-edit-description"
            testId="video-edit-description-pair"
          >
            {(lang, { heading }) => (
              <textarea
                value={lang === 'en' ? formData.descriptionEn : formData.descriptionAr}
                data-testid={`video-edit-description-${lang}`}
                aria-labelledby={heading}
                dir={lang === 'ar' ? 'rtl' : 'ltr'}
                lang={lang}
                onChange={(e) => handleInputChange(lang === 'en' ? 'descriptionEn' : 'descriptionAr', e.target.value)}
                rows={6}
                className={`${inputClass} resize-y py-2`}
                placeholder={lang === 'en' ? boxText('en').enterDescriptionEnglish : boxText('ar').enterDescriptionArabic}
              />
            )}
          </BilingualPair>
        </div>

        {/* Thumbnail Selector */}
        {/* Studio's Needs attention chips link here (#video-edit-thumbnail) */}
        <div id="video-edit-thumbnail" className="scroll-mt-32">
          <ThumbnailSelector
            videoId={video.id}
            currentThumbnailUrl={video.thumbnailUrl}
            thumbnailChoices={video.thumbnailChoices}
            selectedThumbnailChoice={video.selectedThumbnailChoice}
            choicesPending={video.uploadStatus === 'processing' || video.uploadStatus === 'uploading'}
            channelId={video.channelId || channelId}
            onThumbnailChange={(url) => handleInputChange('thumbnailUrl', url)}
            videoWidth={video.width}
            videoHeight={video.height}
          />
        </div>

        <TagField
          value={{ tags: formData.tags, draft: tagDraft }}
          onChange={setTags}
          channelId={video.channelId || channelId}
          video={{ videoId: video.id, title: { ar: formData.titleAr, en: formData.titleEn }, description: { ar: formData.descriptionAr, en: formData.descriptionEn } }}
          inputId={TAGS_INPUT}
          testId="video-edit-tags"
        />

        {/* Category */}
        <CategorySelector
          value={categoryState.category}
          onChange={(category) => {
            setCategoryState(pickCategory(category));
            setError(null);
            setSuccess(null);
          }}
          suggestion={categorySuggestion}
          aiSelected={categoryState.aiApplied}
          suggesting={categorySuggesting}
          onConfirm={() => setCategoryState((prev) => pickCategory(prev.category))}
        />
        <KidsCheckNotice videoId={video.id} channelId={video.channelId || channelId} savedCount={savedCount} first={studio?.firstData?.kidsCheck} />

        {collabOn && (
          // The rows stand on a plate, not on the lantern street; on the upload page they are inside its card
          <div className="street-plate w-full!">
          <CollaboratorsField channelId={video.channelId || channelId || ''} rows={collab.rows} onChange={collab.setRows} max={collab.max} status={collab.status} onRetry={() => void collab.retry()} kids={(video as { madeForKids?: boolean }).madeForKids === true} disabled={isSaving} />
          </div>
        )}
        {studio && (
          <section aria-labelledby="video-edit-playlists" className="space-y-2">
            <h2 id="video-edit-playlists" className="text-sm font-semibold">{t.studio.nav.playlists}</h2>
            {studio.playlistAction}
          </section>
        )}
        {studio && preview}

        {/* Privacy: a video waiting for its premiere is opened by it (wiki E17 §5.4) */}
        {held ? <HeldForPremiere channelId={channelId} streamId={held} /> : <div>
          <label className="block text-sm font-medium mb-2 dark:text-white">
            {t.video.videoPrivacy}
          </label>
          <div className="space-y-2">
            <OptionCard
              name="privacy"
              checked={formData.isPublic}
              onSelect={() => setVisibility('public')}
              inputTestId="video-edit-privacy-public"
              title={t.video.public}
              help={t.video.publicVideo}
            />
            <OptionCard
              name="privacy"
              checked={!formData.isPublic && formData.isUnlisted}
              onSelect={() => setVisibility('unlisted')}
              inputTestId="video-edit-privacy-unlisted"
              title={t.video.unlisted ?? 'Unlisted'}
              help={t.video.unlistedVideo}
            />
            <OptionCard
              name="privacy"
              checked={!formData.isPublic && !formData.isUnlisted}
              onSelect={() => setVisibility('private')}
              inputTestId="video-edit-privacy-private"
              title={t.video.private}
              help={t.video.privateVideo}
            />
          </div>
        </div>}

        {/* Comment settings (Story 29.2) */}
        <fieldset data-testid="video-edit-comment-settings">
          <legend className="block text-sm font-medium mb-1 dark:text-white">{t.comments.settingsLabel}</legend>
          <p className="text-sm text-gray-600 dark:text-gray-400 mb-2">{t.comments.settingsHelp}</p>
          <CommentApprovalNote about="setting" className="mb-2" />
          <div className="space-y-2">
            {COMMENT_SETTING_OPTIONS.map((option) => (
              <label key={option} className="flex items-center gap-3 p-3 border dark:border-gray-600 rounded-lg cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800">
                <input
                  type="radio"
                  name="commentSettings"
                  value={option}
                  checked={formData.commentSettings === option}
                  onChange={() => setFormData((prev) => ({ ...prev, commentSettings: option }))}
                  className="w-4 h-4"
                  data-testid={`video-edit-comments-${option}`}
                />
                <span className="dark:text-white">
                  {option === 'on' ? t.comments.settingOn : option === 'held' ? t.comments.settingHeld : t.comments.settingOff}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {/* Per-video offline downloads toggle (E14-S5; hidden when offlineDownloads switch is off) */}
        {offlineDownloadsOn && (
          <fieldset data-testid="video-edit-downloads">
            <legend className="block text-sm font-medium mb-1 text-foreground">{t.video.allowDownloadsLabel}</legend>
            <label className="flex items-start gap-3 p-3 border border-border rounded-lg cursor-pointer hover:bg-muted">
              <input
                type="checkbox"
                checked={formData.allowDownloads}
                onChange={(e) => {
                  setAllowDownloadsDirty(true);
                  handleInputChange('allowDownloads', e.target.checked);
                }}
                className="w-4 h-4 mt-0.5"
                data-testid="video-edit-allow-downloads"
              />
              <div>
                <div className="text-sm font-medium text-foreground">{t.video.allowDownloadsToggle}</div>
                <p className="text-xs text-muted-foreground mt-0.5">{t.video.allowDownloadsHelp}</p>
              </div>
            </label>
          </fieldset>
        )}

        {/* Upload as Short / as video (wins over detection) */}
        <VideoFormatChoice
          value={formData.format}
          onChange={(format) => setFormData((prev) => ({ ...prev, format }))}
          name="videoEditFormat"
          testIdPrefix="video-edit-format"
        />

        {/* Schedule Publication Section */}
        {!held && <ScheduleSection
          videoId={video.id}
          channelId={channelId}
          isPublic={formData.isPublic}
          scheduledPublishDate={video.scheduledPublishDate}
          scheduledPublishStatus={video.scheduledPublishStatus}
          onScheduleChange={(scheduled, date) => {
            if (scheduled && date) {
              setSuccess(t.schedule?.scheduleSuccess ?? null);
            } else if (!scheduled) {
              setSuccess(t.schedule?.scheduleCancelled ?? null);
            }
          }}
        />}

        {/* Subtitles/Captions Section (Studio's Suggest Shorts panel links here: #video-edit-subtitles) */}
        <div id="video-edit-subtitles" className="scroll-mt-32">
          <SubtitleUploadSection
            videoId={video.id}
            channelId={channelId}
            videoUrl={video.videoUrl}
            posterUrl={video.thumbnailUrl}
            spokenLanguage={formData.language === 'both' ? undefined : formData.language}
          />
        </div>

        {/* Audio tracks: dubs, commentary, audio description (AUN-MULTI-AUDIO) */}
        <AudioTracksPanel videoId={video.id} channelId={video.channelId || channelId} spokenLanguage={formData.language === 'both' ? undefined : formData.language} />

        {/* Video Chapters Section */}
        <div>
          <label className="block text-sm font-medium mb-2 dark:text-white">
            {t.video.chapters}
          </label>
          <p className="text-sm text-gray-600 dark:text-gray-400 mb-4">
            {t.video.chapterParserHelp}
          </p>

          {/* Chapter Mode Selector */}
          {chapterMode === 'none' && (
            // Side by side where both fit, else one under the other with their icons and words lined up:
            // side by side on a narrow phone they made the page scroll sideways
            <div className="@container"><div className="grid gap-3 @min-[31rem]:grid-cols-2">
              <button
                type="button"
                data-testid="chapter-mode-manual"
                onClick={() => setChapterMode('manual')}
                className="min-w-0 flex items-center @min-[31rem]:justify-center gap-2 px-6 py-4 border dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
              >
                <Edit3 size={20} className="shrink-0 text-blue-500" />
                <div className="min-w-0 text-start [overflow-wrap:anywhere]">
                  <div className="font-medium dark:text-white">{t.video.manualChapters}</div>
                  <div className="text-sm text-gray-600 dark:text-gray-400">
                    {t.video.createChaptersManually}
                  </div>
                </div>
              </button>
              <button
                type="button"
                data-testid="chapter-mode-upload"
                onClick={() => setChapterMode('upload')}
                className="min-w-0 flex items-center @min-[31rem]:justify-center gap-2 px-6 py-4 border dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors"
              >
                <FileText size={20} className="shrink-0 text-green-500" />
                <div className="min-w-0 text-start [overflow-wrap:anywhere]">
                  <div className="font-medium dark:text-white">{t.video.importedChapters}</div>
                  <div className="text-sm text-gray-600 dark:text-gray-400">
                    {t.video.uploadChapterFile}
                  </div>
                </div>
              </button>
            </div></div>
          )}

          {/* Manual Chapter Editor */}
          {chapterMode === 'manual' && (
            <ChapterEditor
              ref={chapterEditor}
              videoDuration={video.duration || 0}
              initialChapters={chapters}
              onDirtyChange={setChaptersChanged}
              onCancel={closeChapters}
              className="rounded-lg border p-4 dark:border-gray-600"
            />
          )}

          {/* Chapter Upload */}
          {chapterMode === 'upload' && (
            <div className="border dark:border-gray-600 rounded-lg p-4">
              <ChapterUpload
                videoId={video.id}
                videoDuration={video.duration || 0}
                onChaptersParsed={async (parsedChapters) => {
                  if (parsedChapters.some((chapter) => longerThan(chapter.title, CHAPTER_TITLE_MAX))) {
                    setError(apiErrorMessage(TITLE_TOO_LONG, 400, lang));
                    return;
                  }
                  try {
                    const result = await updateChapters(video.id, parsedChapters, 'imported');
                    if (result?.success) {
                      setChapters(parsedChapters);
                      setSuccess(fillTemplate(isRTL ? 'ar' : 'en', t.video.chaptersDetected ?? '', { count: parsedChapters.length }));
                      setChapterMode('none');
                    } else {
                      setError(result?.error || t.errors.genericError);
                    }
                  } catch (err) {
                    logger.error('Error saving chapters:', err);
                    setError(t.errors.genericError);
                  }
                }}
                onCancel={() => setChapterMode('none')}
              />
            </div>
          )}

          {/* Show current chapters if they exist */}
          {chapters.length > 0 && chapterMode === 'none' && (
            <div data-testid="chapter-summary" data-count={chapters.length} className="mt-4 p-4 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-lg">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-green-700 dark:text-green-400">
                    {fillTemplate(isRTL ? 'ar' : 'en', t.video.chaptersDetected ?? '', { count: chapters.length })}
                  </p>
                  <p className="text-xs text-green-600 dark:text-green-500 mt-1">
                    {t.video.clickToEditChapters}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="chapter-edit-existing"
                  onClick={() => setChapterMode('manual')}
                  className="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors text-sm"
                >
                  {t.video.editChapter}
                </button>
              </div>
            </div>
          )}
        </div>

        {children}
        {studio ? (
          <PageSave bar className="justify-end" testId="studio-edit-actions">
            <div className="me-auto min-w-0 space-y-1">{unsaved}{feedback}</div>
            <Button type="button" onClick={handleSave} disabled={isSaving || !hasUnsavedChanges} className="min-h-11!" data-testid="video-edit-save">
              {isSaving ? t.video.saving : t.common.save}
            </Button>
          </PageSave>
        ) : (
          <PageSave className="border-t pt-4 dark:border-gray-700">
            <div className="basis-full empty:hidden">{feedback}</div>
            <button
              type="button"
              data-testid="video-edit-cancel"
              onClick={handleCancel}
              disabled={isSaving}
              className="px-6 py-3 border dark:border-gray-600 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors dark:text-white font-medium"
            >
              {t.common.cancel}
            </button>
            <button
              type="button"
              data-testid="video-edit-save"
              onClick={handleSave}
              disabled={isSaving || !hasUnsavedChanges}
              className="flex-1 px-6 py-3 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors aun-disabled-primary disabled:cursor-not-allowed font-medium"
            >
              {isSaving ? t.video.saving : t.video.saveChanges}
            </button>
          </PageSave>
        )}
      </div>
    </div>
  );
}
