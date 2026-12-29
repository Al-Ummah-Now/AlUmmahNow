'use client';

import React, { useCallback, useRef } from 'react';
import { useLanguage } from '@/hooks/useLanguage';
import { VIDEO_PICKER_ACCEPT } from '@/lib/upload/video-formats';

/** One hidden file input for "Choose the video" on any row: `pick` opens it and hands over the chosen file. */
export function useVideoPicker(testId: string) {
  const { t } = useLanguage();
  const inputRef = useRef<HTMLInputElement>(null);
  const onFileRef = useRef<((file: File) => void) | null>(null);
  const pick = useCallback((onFile: (file: File) => void) => {
    onFileRef.current = onFile;
    inputRef.current?.click();
  }, []);
  const input = (
    <input
      ref={inputRef}
      type="file"
      accept={VIDEO_PICKER_ACCEPT}
      className="hidden"
      aria-label={t.upload.selectFile}
      data-testid={testId}
      onChange={(event) => {
        const file = event.target.files?.[0];
        // Reset now, so the same file can be chosen again
        event.target.value = '';
        if (file) onFileRef.current?.(file);
      }}
    />
  );
  return { pick, input };
}
