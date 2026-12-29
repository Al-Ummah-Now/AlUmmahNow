'use client';

import React from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import type { UnfinishedRow } from '@/hooks/useUnfinishedUploads';
import { rowView } from '@/lib/upload/row-view';
import { UploadRow } from './UploadRow';
import { useVideoPicker } from './useVideoPicker';

interface UnfinishedUploadsProps {
  rows: UnfinishedRow[];
  onChoose: (row: UnfinishedRow, file: File) => void;
  onRemove: (row: UnfinishedRow) => void;
}

/** What a closed page left unfinished: choosing the same file goes on from what the server has. */
export function UnfinishedUploads({ rows, onChoose, onRemove }: UnfinishedUploadsProps) {
  const { t, lang } = useLanguage();
  const { pick, input } = useVideoPicker('unfinished-file-input');
  if (rows.length === 0) return null;
  return (
    <section className="c mb-6 p-4 md:p-6" aria-labelledby="unfinished-uploads-title" data-testid="unfinished-uploads">
      <h2 id="unfinished-uploads-title" className="mb-4 text-lg font-semibold md:text-xl">{t.uploadStatus.line.unfinishedTitle}</h2>
      {input}
      <div className="upq-list">
        {rows.map((row) => (
          <UploadRow
            key={row.upload.videoId}
            title={row.upload.title || row.upload.name}
            view={rowView(t, lang, {
              status: 'paused', progress: (row.savedBytes / Math.max(1, row.upload.size)) * 100, pageClosed: true,
              finishBy: row.upload.finishBy, stop: row.stop, otherFile: row.otherFile,
            })}
            testId="unfinished"
            onAction={(action) => (action === 'choose' ? pick((file) => onChoose(row, file)) : onRemove(row))}
          />
        ))}
      </div>
    </section>
  );
}
