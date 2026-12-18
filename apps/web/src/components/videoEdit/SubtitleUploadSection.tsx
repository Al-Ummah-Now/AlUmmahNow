import { dateTimeFormat, fillTemplate, formatBytes, type PendingSubtitle } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger-client';

import React, { useState, useEffect, useCallback } from 'react';
import { Plus, Star, Languages, FileText, Calendar, HardDrive, Loader2 } from 'lucide-react';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import { useLanguage } from '@/hooks/useLanguage';
import {
  listSubtitles,
  deleteSubtitle,
  setDefaultSubtitle,
} from '@/lib/api/subtitles';
import type { SubtitleTrack } from '@/lib/api/subtitles-types';
import { SUPPORTED_LANGUAGES } from '@/lib/api/subtitles-types';
import SubtitleUploadModal from './SubtitleUploadModal';
import CaptionDraftsPanel from './captions/CaptionDraftsPanel';
import PendingCaptionImport from './captions/PendingCaptionImport';
import { reportError } from '@/lib/errors/reporter';
import { CaptionDownloadButton, CaptionDownloadFormats } from './captions/CaptionDownloadMenu';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';

interface SubtitleUploadSectionProps {
  videoId: string;
  channelId: string;
  className?: string;
  /** For the caption draft editor's player */
  videoUrl?: string;
  posterUrl?: string;
  /** The video's language when it is one language (Transcribe's first choice) */
  spokenLanguage?: string;
}

/** A language can have two tracks */
const trackId = (track: Pick<SubtitleTrack, 'language' | 'source'>) => `${track.language}-${track.source}`;

/**
 * SubtitleUploadSection Component
 *
 * Manages subtitle tracks for a video in the video edit page:
 * - Lists the published tracks; a language can have two, the creator's own and a machine one, each with
 *   its origin and its own actions
 * - Imports that differ from the creator's own captions, waiting for their decision
 * - Shows language, status, size, upload date, default indicator
 * - Actions: Download (.vtt / .srt, Quran filled by the API), Set as default, Delete
 * - "Add Subtitle" button to open upload modal
 * - Empty state when no subtitles
 *
 * Mobile-first responsive design with full accessibility.
 */
export default function SubtitleUploadSection({
  videoId,
  channelId,
  className = '',
  videoUrl,
  posterUrl,
  spokenLanguage,
}: SubtitleUploadSectionProps) {
  const { t, lang } = useLanguage();

  // State
  const [subtitles, setSubtitles] = useState<SubtitleTrack[]>([]);
  const [pending, setPending] = useState<PendingSubtitle[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<SubtitleTrack | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  /** The track whose download formats are open (one at a time) */
  const [downloading, setDownloading] = useState<string | null>(null);

  // The API decides what each change does to the other tracks (order, default), so it is read again after one
  const loadSubtitles = useCallback(async () => {
    try {
      const listed = await listSubtitles(videoId, {  channelId });
      setSubtitles(listed.tracks);
      setPending(listed.pending);
    } catch (error) {
      logger.error('Failed to load subtitles:', error);
    } finally {
      setIsLoading(false);
    }
  }, [videoId, channelId]);

  // Load subtitles on mount
  useEffect(() => {
    loadSubtitles();
  }, [loadSubtitles]);

  const act = async (action: 'default' | 'delete', subtitle: SubtitleTrack) => {
    setActionLoading(`${action}-${trackId(subtitle)}`);
    setNotice(null);
    try {
      const run = action === 'default' ? setDefaultSubtitle : deleteSubtitle;
      const result = await run(videoId, subtitle.language, subtitle.source, { channelId });
      if (!result?.success) throw new Error(result?.error?.message ?? `subtitle ${action} failed`);
      await loadSubtitles();
    } catch (error) {
      setNotice(t.captions.tracks.actionFailed);
      reportError(error, { shown: true, extra: { videoId, language: subtitle.language, source: subtitle.source, action } });
    } finally {
      setActionLoading(null);
      setDeleteConfirm(null);
    }
  };

  const getLanguageInfo = (code: string) => {
    const langInfo = SUPPORTED_LANGUAGES.find((l) => l.code === code);
    return langInfo || { code, name: code, nameAr: code, flag: '🌐', rtl: false };
  };

  const languageName = (code: string) => (lang === 'ar' ? getLanguageInfo(code).nameAr : getLanguageInfo(code).name);

  const originLabel = ({ note, edited }: SubtitleTrack): string => {
    const tt = t.captions.tracks;
    if (note === 'auto_translated') return edited ? tt.autoTranslatedEdited : tt.autoTranslated;
    if (note === 'auto_generated') return edited ? tt.autoGeneratedEdited : tt.autoGenerated;
    return tt.uploaded;
  };
  const hasBoth = (language: string) => subtitles.filter((sub) => sub.language === language).length > 1;

  const formatFileSize = (bytes: number): string => formatBytes(lang, bytes);

  const formatDate = (dateStr: string): string => {
    const date = new Date(dateStr);
    return dateTimeFormat(lang === 'ar' ? 'ar' : 'en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(date);
  };

  const getStatusBadge = (status: SubtitleTrack['status']) => {
    switch (status) {
      case 'active':
        return (
          <Badge variant="default" className="bg-green-500 text-white">
            {t.subtitle?.statusActive || 'Active'}
          </Badge>
        );
      case 'processing':
        return (
          <Badge variant="default" className="bg-blue-500 text-white">
            {t.subtitle?.statusProcessing || 'Processing'}
          </Badge>
        );
      case 'failed':
        return (
          <Badge variant="destructive">
            {t.subtitle?.statusFailed || 'Failed'}
          </Badge>
        );
    }
  };

  // An automatic track leaves room for the creator's own file in its language
  const existingLanguages = subtitles.filter((sub) => sub.source === 'creator').map((sub) => sub.language);

  return (
    <div className={`space-y-4 md:space-y-6 ${className}`}>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h3 className="
            text-lg
            md:text-xl
            font-semibold
            dark:text-white
            flex
            items-center
            gap-2
          ">
            <Languages className="w-5 h-5 md:w-6 md:h-6" />
            {t.subtitle?.subtitles || 'Captions'}
          </h3>
          <p className="
            text-xs
            md:text-sm
            text-gray-600
            dark:text-gray-400
            mt-1
          ">
            {t.subtitle?.subtitlesDescription ||
              'Upload caption files in multiple languages'}
          </p>
        </div>

        <Button
          type="button"
          data-testid="subtitle-add"
          onClick={() => setIsModalOpen(true)}
          disabled={isLoading}
          className="
            w-full
            sm:w-auto
            h-10
            md:h-11
            bg-blue-600
            hover:bg-blue-700
            text-white
            flex
            items-center
            gap-2
          "
        >
          <Plus className="w-4 h-4 md:w-5 md:h-5" />
          {t.subtitle?.addSubtitle || 'Add captions'}
        </Button>
      </div>

      {/* Caption drafts (AUN-CAPTIONS): machine captions to review and publish */}
      <CaptionDraftsPanel videoId={videoId} channelId={channelId} videoUrl={videoUrl} posterUrl={posterUrl} onPublished={loadSubtitles} spokenLanguage={spokenLanguage} />

      {pending.map((p) => (
        <PendingCaptionImport key={p.language} videoId={videoId} channelId={channelId} pending={p} languageLabel={languageName(p.language)} onDecided={loadSubtitles} />
      ))}

      {notice && (
        <p role="alert" data-testid="subtitle-notice" className="text-sm text-[var(--fanous-color-error-text)]">
          {notice}
        </p>
      )}

      {/* Loading State */}
      {isLoading && (
        <div className="flex items-center justify-center p-8 md:p-12">
          <Loader2 className="w-6 h-6 md:w-8 md:h-8 animate-spin text-blue-500" />
        </div>
      )}

      {/* Empty State */}
      {!isLoading && subtitles.length === 0 && (
        <Card className="
          p-6
          md:p-8
          text-center
          dark:bg-gray-800
          dark:border-gray-700
        ">
          <FileText className="
            w-12 h-12
            md:w-16 md:h-16
            mx-auto
            text-gray-400
            dark:text-gray-500
            mb-4
          " />
          <h4 className="
            text-base
            md:text-lg
            font-semibold
            text-gray-700
            dark:text-gray-300
            mb-2
          ">
            {t.subtitle?.noSubtitles || 'No captions yet'}
          </h4>
          <p className="
            text-sm
            md:text-base
            text-gray-600
            dark:text-gray-400
            mb-4
            max-w-md
            mx-auto
          ">
            {t.subtitle?.noSubtitlesDescription ||
              'Add captions so more viewers can follow your video, in more languages'}
          </p>
          <Button
            type="button"
            data-testid="subtitle-add-first"
            onClick={() => setIsModalOpen(true)}
            className="bg-blue-600 hover:bg-blue-700 text-white"
          >
            <Plus className="w-4 h-4 me-2" />
            {t.subtitle?.uploadFirstSubtitle || 'Add captions'}
          </Button>
        </Card>
      )}

      {/* Subtitle List */}
      {!isLoading && subtitles.length > 0 && (
        <div className="
          grid
          grid-cols-1
          gap-3
          md:gap-4
        ">
          {subtitles.map((subtitle) => {
            const langInfo = getLanguageInfo(subtitle.language);
            const id = trackId(subtitle);
            const isProcessing = !!actionLoading;
            const origin = originLabel(subtitle);
            const name = `${languageName(subtitle.language)}${lang === 'ar' ? '،' : ','} ${origin}`;

            return (
              <Card
                key={id}
                role="group"
                aria-label={name}
                data-testid="subtitle-track"
                data-language={subtitle.language}
                data-source={subtitle.source}
                data-default={subtitle.isDefault ? 'true' : 'false'}
                className="
                  p-4
                  md:p-5
                  dark:bg-gray-800
                  dark:border-gray-700
                  transition-shadow
                  hover:shadow-md
                "
              >
                <div className="
                  flex
                  flex-col
                  sm:flex-row
                  sm:items-center
                  sm:justify-between
                  gap-3
                ">
                  {/* Left: Language Info */}
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    <span className="text-2xl md:text-3xl flex-shrink-0">
                      {langInfo.flag}
                    </span>

                    <div className="flex-1 min-w-0 space-y-1">
                      {/* Language Name */}
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="
                          text-base
                          md:text-lg
                          font-semibold
                          text-gray-900
                          dark:text-gray-100
                        ">
                          {languageName(subtitle.language)}
                        </h4>
                        <Badge variant="outline" data-testid="subtitle-origin" className="text-foreground">
                          {origin}
                        </Badge>
                        {subtitle.isDefault && (
                          <Badge className="bg-blue-500 text-white flex items-center gap-1">
                            <Star className="w-3 h-3 fill-current" />
                            {t.subtitle?.default || 'Default'}
                          </Badge>
                        )}
                        {getStatusBadge(subtitle.status)}
                      </div>

                      {subtitle.source === 'creator' && hasBoth(subtitle.language) && (
                        <p className="text-xs text-muted-foreground [text-wrap:balance]">
                          {t.captions.tracks.both.replace('{language}', languageName(subtitle.language))}
                        </p>
                      )}

                      {!!subtitle.longCuesSplit && (
                        <p className="text-xs text-muted-foreground">
                          {fillTemplate(lang, t.subtitle.longCuesSplit, { count: subtitle.longCuesSplit })}
                        </p>
                      )}

                      {/* Metadata */}
                      <div className="
                        flex
                        flex-wrap
                        items-center
                        gap-x-3
                        gap-y-1
                        text-xs
                        md:text-sm
                        text-gray-600
                        dark:text-gray-400
                      ">
                        <span className="flex items-center gap-1">
                          <HardDrive className="w-3 h-3 md:w-4 md:h-4" />
                          {formatFileSize(subtitle.fileSize)}
                        </span>
                        <span className="flex items-center gap-1">
                          <Calendar className="w-3 h-3 md:w-4 md:h-4" />
                          {formatDate(subtitle.uploadDate)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Right: Actions */}
                  <div className="
                    flex
                    flex-wrap
                    items-center
                    gap-2
                    sm:flex-shrink-0
                  ">
                    {subtitle.status === 'active' && (
                      <CaptionDownloadButton
                        language={subtitle.language}
                        languageLabel={name}
                        source={subtitle.source}
                        look="track"
                        expanded={downloading === id}
                        onToggle={() => setDownloading((cur) => (cur === id ? null : id))}
                        t={t.captions.download}
                      />
                    )}
                    {!subtitle.isDefault && subtitle.status === 'active' && (
                      <Button
                        variant="outline"
                        size="sm"
                        type="button"
                        data-testid="subtitle-set-default"
                        aria-label={`${t.subtitle?.setDefault || 'Set Default'} (${name})`}
                        onClick={() => void act('default', subtitle)}
                        disabled={isProcessing}
                        className="
                          h-8
                          md:h-9
                          text-xs
                          md:text-sm
                          dark:border-gray-600
                          dark:text-white
                          dark:hover:bg-gray-700
                          min-w-[100px]
                          md:min-w-[120px]
                        "
                      >
                        {actionLoading === `default-${id}` ? (
                          <Loader2 className="w-3 h-3 md:w-4 md:h-4 animate-spin" />
                        ) : (
                          <>
                            <Star className="w-3 h-3 md:w-4 md:h-4 me-1" />
                            {t.subtitle?.setDefault || 'Set Default'}
                          </>
                        )}
                      </Button>
                    )}

                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      data-testid="subtitle-delete"
                      onClick={() => setDeleteConfirm(subtitle)}
                      disabled={isProcessing}
                      className="
                        h-8
                        md:h-9
                        text-xs
                        md:text-sm
                        border-red-200
                        text-red-600
                        hover:bg-red-50
                        hover:border-red-300
                        dark:border-red-800
                        dark:text-red-400
                        dark:hover:bg-red-900/20
                        min-w-[44px]
                        min-h-[44px]
                      "
                      aria-label={`${t.subtitle?.deleteSubtitle || 'Delete captions'} (${name})`}
                    >
                      {actionLoading === `delete-${id}` ? (
                        <Loader2 className="w-3 h-3 md:w-4 md:h-4 animate-spin" />
                      ) : (
                        <Trash2 className="w-3 h-3 md:w-4 md:h-4" />
                      )}
                    </Button>
                  </div>
                </div>
                {downloading === id && subtitle.status === 'active' && (
                  <CaptionDownloadFormats
                    videoId={videoId}
                    language={subtitle.language}
                    languageLabel={name}
                    source={subtitle.source}
                    t={t.captions.download}
                    onClose={() => setDownloading(null)}
                  />
                )}
              </Card>
            );
          })}
        </div>
      )}

      {/* Upload Modal */}
      <SubtitleUploadModal
        videoId={videoId}
        channelId={channelId}
        open={isModalOpen}
        onOpenChange={setIsModalOpen}
        onUploadSuccess={() => void loadSubtitles()}
        existingLanguages={existingLanguages}
      />

      {/* Delete Confirmation Dialog */}
      <AlertDialog
        open={deleteConfirm !== null}
        onOpenChange={(open) => !open && setDeleteConfirm(null)}
      >
        <AlertDialogContent className="
          w-[calc(100%-2rem)]
          max-w-md
          dark:bg-gray-800
          dark:border-gray-700
        ">
          <AlertDialogHeader>
            <AlertDialogTitle className="dark:text-white">
              {t.subtitle?.confirmDelete || 'Delete these captions?'}
            </AlertDialogTitle>
            <AlertDialogDescription className="dark:text-gray-400">
              {deleteConfirm && hasBoth(deleteConfirm.language)
                ? t.captions.tracks.deleteOne.replace('{language}', languageName(deleteConfirm.language))
                : t.subtitle?.confirmDeleteDescription ||
                  'This deletes the captions for this language. You can’t undo it.'}
              {deleteConfirm && (
                <span className="block mt-2 font-medium text-gray-900 dark:text-gray-100">
                  {languageName(deleteConfirm.language)} · {originLabel(deleteConfirm)}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="
            flex-col-reverse
            sm:flex-row
            gap-2
            sm:gap-3
          ">
            <AlertDialogCancel className="
              w-full
              sm:w-auto
              dark:border-gray-600
              dark:text-white
              dark:hover:bg-gray-700
            ">
              {t.common?.cancel || 'Cancel'}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="subtitle-delete-confirm"
              onClick={() => deleteConfirm && void act('delete', deleteConfirm)}
              className="
                w-full
                sm:w-auto
                bg-red-600
                hover:bg-red-700
                text-white
              "
            >
              {t.subtitle?.delete || 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
