import type { PendingSubtitle } from '@al-ummah/shared-types';
import { logger } from '@/lib/logger-client';

import React, { useState, useEffect, useCallback } from 'react';
import { Plus, Languages, FileText } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { listSubtitles } from '@/lib/api/subtitles';
import type { SubtitleTrack } from '@/lib/api/subtitles-types';
import { SUPPORTED_LANGUAGES } from '@/lib/api/subtitles-types';
import SubtitleUploadModal from './SubtitleUploadModal';
import CaptionVersionsPanel from './captions/CaptionVersionsPanel';
import PendingCaptionImport from './captions/PendingCaptionImport';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

interface SubtitleUploadSectionProps {
  videoId: string;
  channelId: string;
  className?: string;
  /** For the caption editor's player */
  videoUrl?: string;
  posterUrl?: string;
  /** The video's language when it is one language (Transcribe's first choice) */
  spokenLanguage?: string;
}

/**
 * A video's captions on the video edit page: adding a file (published at once, as a new version), the
 * imports that wait for the creator's decision, and every version by language (CaptionVersionsPanel).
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
  const [tracks, setTracks] = useState<SubtitleTrack[]>([]);
  const [pending, setPending] = useState<PendingSubtitle[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  /** A file was uploaded or an import decided: the versions are read again */
  const [refreshKey, setRefreshKey] = useState(0);

  const loadTracks = useCallback(async () => {
    try {
      const listed = await listSubtitles(videoId, { channelId });
      setTracks(listed.tracks);
      setPending(listed.pending);
    } catch (error) {
      logger.error('Failed to load subtitles:', error);
    }
  }, [videoId, channelId]);

  useEffect(() => {
    void loadTracks();
  }, [loadTracks]);

  const changed = async () => {
    await loadTracks();
    setRefreshKey((key) => key + 1);
  };

  const languageName = (code: string) => {
    const known = SUPPORTED_LANGUAGES.find((l) => l.code === code);
    return known ? (lang === 'ar' ? known.nameAr : known.name) : code;
  };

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

      {pending.map((p) => (
        <PendingCaptionImport key={p.language} videoId={videoId} channelId={channelId} pending={p} languageLabel={languageName(p.language)} onDecided={changed} />
      ))}

      <CaptionVersionsPanel
        videoId={videoId}
        channelId={channelId}
        videoUrl={videoUrl}
        posterUrl={posterUrl}
        tracks={tracks}
        onTracksChanged={loadTracks}
        refreshKey={refreshKey}
        spokenLanguage={spokenLanguage}
        empty={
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
        }
      />

      <SubtitleUploadModal videoId={videoId} channelId={channelId} open={isModalOpen} onOpenChange={setIsModalOpen} onUploadSuccess={() => void changed()} />
    </div>
  );
}
