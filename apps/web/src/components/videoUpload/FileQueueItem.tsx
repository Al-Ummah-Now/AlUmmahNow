"use client";

import React from 'react';
import type { UploadQueueItem } from '@al-ummah/shared-types';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import { useUploadResult } from '@/lib/notifications/upload-results';
import type { ProcessingPhase } from '@/lib/upload/processing-status';
import { rowView, type RowAction } from '@/lib/upload/row-view';
import { UploadRow } from './UploadRow';

interface FileQueueItemProps {
  file: UploadQueueItem;
  /** Server-side processing once the file's bytes are uploaded (status completed) */
  processingPhase?: ProcessingPhase;
  /** The person's internet is slow */
  slow?: boolean;
  onAction: (action: RowAction) => void;
  /** This row's category picker (batch uploader) */
  categorySlot?: React.ReactNode;
  /** This row's playlists (batch uploader) */
  playlistSlot?: React.ReactNode;
  /** The row's checkbox for "Set values" on ticked files */
  selectSlot?: React.ReactNode;
  /** The row's own title fields (en/ar) */
  titleSlot?: React.ReactNode;
  /** Shown instead of the file name once the row has a title */
  displayTitle?: string;
}

export function FileQueueItem({
  file,
  processingPhase: processingPhaseProp,
  slow,
  onAction,
  categorySlot,
  playlistSlot,
  selectSlot,
  titleSlot,
  displayTitle,
}: FileQueueItemProps) {
  const { t, lang } = useLanguage();
  // Processing result pushed in real time (shown here instead of a toast, NotificationCenter)
  // wins over the polled phase
  const processed = useUploadResult(file.status === 'completed' ? file.videoId : null);
  const processingPhase: ProcessingPhase | undefined = processingPhaseProp ? processed ?? processingPhaseProp : undefined;
  const view = rowView(t, lang, { ...file, slow, processingPhase, error: undefined });

  return (
    <div
      data-testid="batch-file"
      data-status={file.status}
      data-phase={file.phase ?? ''}
      data-processing={processingPhase ?? ''}
      data-video-id={file.videoId || ''}
      data-reconnecting={file.reconnecting ? 'true' : 'false'}
      data-bytes-uploaded={file.bytesUploaded}
    >
      <UploadRow
        title={displayTitle || file.metadata.title || file.file.name}
        view={view}
        onAction={onAction}
        testId="batch-file"
        lead={selectSlot}
        links={
          <>
            {file.videoId && view.state === 'alreadyUploaded' && (
              <Link href={`/${lang}/video/${file.videoId}`} data-testid="batch-file-view-video" className="ups-row-link">
                {t.batch.viewVideo}
              </Link>
            )}
            {file.videoId && view.state === 'ready' && (
              <Link href={`/${lang}/video/${file.videoId}`} className="ups-row-link" data-testid="batch-file-view">
                {t.uploadStatus.viewVideo}
              </Link>
            )}
            {file.videoId && ['done', 'ready', 'processingFailed'].includes(view.state) && (
              <Link href={`/${lang}/studio/video/${file.videoId}/edit`} className="ups-row-link" data-testid="batch-file-edit">
                {t.uploadStatus.editVideo}
              </Link>
            )}
          </>
        }
      >
        {(titleSlot || categorySlot || playlistSlot) && (
          <>
            {titleSlot && <div data-testid="batch-file-titles">{titleSlot}</div>}
            {categorySlot && <div className="max-w-md" data-testid="batch-file-category">{categorySlot}</div>}
            {playlistSlot && <div className="max-w-md" data-testid="batch-file-playlists">{playlistSlot}</div>}
          </>
        )}
      </UploadRow>
    </div>
  );
}
