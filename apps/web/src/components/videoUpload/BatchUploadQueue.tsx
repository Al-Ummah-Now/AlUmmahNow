"use client";

import React from 'react';
import { UploadQueueItem, formatNumber } from '@al-ummah/shared-types';
import { FileQueueItem } from './FileQueueItem';
import { useVideoPicker } from './useVideoPicker';
import { Pause, Play, X, RotateCcw, Info, CheckCircle2 } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import type { RowAction } from '@/lib/upload/row-view';
import type { BatchNotice, ProcessingPhase } from '@/lib/upload/processing-status';
import '@/theme/upload-status.css';

interface BatchUploadQueueProps {
  files: UploadQueueItem[];
  /** The person's internet is slow */
  isSlow?: boolean;
  /** Server-side processing of each uploaded file, by video id */
  processingPhases?: Record<string, ProcessingPhase>;
  /** What happens next for the whole queue (see batchNotice) */
  notice?: BatchNotice;
  onPauseAll: () => void;
  onResumeAll: () => void;
  onCancelAll: () => void;
  onRemoveFile: (fileId: string) => void;
  onPauseFile: (fileId: string) => void;
  onResumeFile: (fileId: string) => void;
  onCancelFile: (fileId: string) => void;
  onRetryFile: (fileId: string) => void;
  /** Another file for this row (it was too large, or is no longer on the device) */
  onChooseFile: (fileId: string, chosen: File) => void;
  onSignIn: () => void;
  onReadTerms: () => void;
  /** Category picker for a row (batch uploader) */
  renderCategory?: (file: UploadQueueItem) => React.ReactNode;
  /** Playlist picker for a row (batch uploader: the batch's playlists or its own) */
  renderPlaylists?: (file: UploadQueueItem) => React.ReactNode;
  /** A row's checkbox and its own title fields ("Set values") */
  renderSelect?: (file: UploadQueueItem) => React.ReactNode;
  renderTitles?: (file: UploadQueueItem) => React.ReactNode;
  titleOf?: (file: UploadQueueItem) => string | undefined;
  /** Above the rows: select all, "Set values" */
  toolbar?: React.ReactNode;
}

export function BatchUploadQueue({
  files,
  isSlow = false,
  processingPhases = {},
  notice = null,
  onPauseAll,
  onResumeAll,
  onCancelAll,
  onRemoveFile,
  onPauseFile,
  onResumeFile,
  onCancelFile,
  onRetryFile,
  onChooseFile,
  onSignIn,
  onReadTerms,
  renderCategory,
  renderPlaylists,
  renderSelect,
  renderTitles,
  titleOf,
  toolbar,
}: BatchUploadQueueProps) {
  const { t, isRTL: _isRTL, lang } = useLanguage();

  const stats = React.useMemo(() => {
    const count = (status: UploadQueueItem['status']) => files.filter((f) => f.status === status).length;
    return {
      completed: count('completed'), uploading: count('uploading'), pending: count('pending'), paused: count('paused'), total: files.length,
      // Rows "Retry failed" can do something about: not a deleted video or a file that must be chosen again
      retryable: files.filter((f) => f.status === 'failed' && (!f.stop || f.stop.reason === 'plan')),
    };
  }, [files]);

  const hasActiveTasks = stats.uploading > 0 || stats.pending > 0 || stats.paused > 0;

  const { pick, input } = useVideoPicker('batch-row-file-input');
  const act = (file: UploadQueueItem, action: RowAction) => {
    switch (action) {
      case 'pause': return onPauseFile(file.id);
      case 'resume': return onResumeFile(file.id);
      case 'cancel': return onCancelFile(file.id);
      case 'remove': return onRemoveFile(file.id);
      case 'again': return onRetryFile(file.id);
      case 'choose': return pick((chosen) => onChooseFile(file.id, chosen));
      case 'signIn': return onSignIn();
      case 'terms': return onReadTerms();
    }
  };

  // One polite announcement per row that finishes processing (not one live region per row)
  const [announcement, setAnnouncement] = React.useState('');
  const announcedRef = React.useRef<Record<string, ProcessingPhase>>({});
  React.useEffect(() => {
    for (const file of files) {
      if (!file.videoId) continue;
      const phase = processingPhases[file.videoId];
      if ((phase === 'ready' || phase === 'failed') && announcedRef.current[file.videoId] !== phase) {
        announcedRef.current[file.videoId] = phase;
        const title = titleOf?.(file) || file.metadata.title || file.file.name;
        setAnnouncement((phase === 'ready' ? t.uploadStatus.announceReady : t.uploadStatus.announceFailed).replace('{title}', title));
      }
    }
  }, [files, processingPhases, t, titleOf]);

  const noticeText =
    notice === 'keepOpen'
      ? t.uploadStatus.batchKeepOpen
      : notice === 'processing'
        ? t.uploadStatus.batchProcessing
        : notice === 'allReady'
          ? t.uploadStatus.batchAllReady
          : '';

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg shadow-lg p-4 md:p-6" data-testid="batch-queue" data-total={stats.total} data-completed={stats.completed}>
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
        <div>
          <h2 className="text-lg md:text-xl font-semibold text-gray-900 dark:text-white">
            {t.batch.uploadQueue}
          </h2>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1" data-testid="batch-summary">
            {t.uploadStatus.uploadedCount.replace('{completed}', formatNumber(lang, stats.completed)).replace('{total}', formatNumber(lang, stats.total))}
          </p>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap gap-2">
          {stats.paused > 0 && (
            <button
              type="button"
              data-testid="batch-resume-all"
              onClick={onResumeAll}
              className="
                flex items-center gap-1.5
                px-3 py-2
                text-sm font-medium
                text-white bg-green-600
                rounded-md
                hover:bg-green-700
                focus:outline-none focus:ring-2 focus:ring-green-500
                transition-colors
                min-w-[100px]
                justify-center
              "
              aria-label={t.batch.resumeAll}
            >
              <Play size={16} />
              <span className="hidden sm:inline">{t.batch.resumeAll}</span>
            </button>
          )}

          {stats.uploading > 0 && (
            <button
              type="button"
              data-testid="batch-pause-all"
              onClick={onPauseAll}
              className="
                flex items-center gap-1.5
                px-3 py-2
                text-sm font-medium
                text-on-brand bg-brand
                rounded-md
                hover:bg-brand-hover
                focus:outline-none focus:ring-2 focus:ring-brand
                transition-colors
                min-w-[100px]
                justify-center
              "
              aria-label={t.batch.pauseAll}
            >
              <Pause size={16} />
              <span className="hidden sm:inline">{t.batch.pauseAll}</span>
            </button>
          )}

          {stats.retryable.length > 0 && (
            <button
              type="button"
              data-testid="batch-retry-failed"
              onClick={() => {
                stats.retryable.forEach((f) => onRetryFile(f.id));
              }}
              className="
                flex items-center gap-1.5
                px-3 py-2
                text-sm font-medium
                text-white bg-blue-600
                rounded-md
                hover:bg-blue-700
                focus:outline-none focus:ring-2 focus:ring-blue-500
                transition-colors
                min-w-[100px]
                justify-center
              "
              aria-label={t.batch.retryFailed}
            >
              <RotateCcw size={16} />
              <span className="hidden sm:inline">{t.batch.retryFailed}</span>
            </button>
          )}

          {hasActiveTasks && (
            <button
              type="button"
              data-testid="batch-cancel-all"
              onClick={onCancelAll}
              className="
                flex items-center gap-1.5
                px-3 py-2
                text-sm font-medium
                text-white bg-red-600
                rounded-md
                hover:bg-red-700
                focus:outline-none focus:ring-2 focus:ring-red-500
                transition-colors
                min-w-[100px]
                justify-center
              "
              aria-label={t.batch.cancelAll}
            >
              <X size={16} />
              <span className="hidden sm:inline">{t.batch.cancelAll}</span>
            </button>
          )}
        </div>
      </div>

      {noticeText && (
        <p className="ups-notice" data-testid="batch-notice" data-notice={notice ?? ''}>
          {notice === 'allReady' ? <CheckCircle2 aria-hidden="true" /> : <Info aria-hidden="true" />}
          <span>{noticeText}</span>
        </p>
      )}
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="batch-processing-announcement">
        {announcement}
      </p>

      {input}
      {toolbar}

      {/* File List */}
      <div className="upq-list">
        {files.length === 0 ? (
          <div className="text-center py-8 text-gray-500 dark:text-gray-400">
            <p>{t.batch.queueEmpty}</p>
          </div>
        ) : (
          files.map((file) => (
            <FileQueueItem
              key={file.id}
              file={file}
              processingPhase={file.status === 'completed' ? (file.videoId && processingPhases[file.videoId]) || 'processing' : undefined}
              slow={isSlow}
              onAction={(action) => act(file, action)}
              categorySlot={renderCategory?.(file)}
              playlistSlot={renderPlaylists?.(file)}
              selectSlot={renderSelect?.(file)}
              titleSlot={renderTitles?.(file)}
              displayTitle={titleOf?.(file)}
            />
          ))
        )}
      </div>
    </div>
  );
}
