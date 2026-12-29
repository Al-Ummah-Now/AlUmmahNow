'use client';

import { useLanguage } from '@/i18n/I18nProvider';
import type { TranscriptLine } from './job-helpers';

/** What became of the lost transcripts, in a job's row: the same words in the Jobs table and in the live list. */
export function TranscriptCounts({ lines }: { lines: readonly TranscriptLine[] }) {
  const { t } = useLanguage();
  if (!lines.length) return null;
  return (
    <div className="mt-1 text-xs text-fg-muted" data-testid="job-progress">
      {lines.map(({ key, count }) => (
        <span key={key} className="block">{t(key, count === undefined ? undefined : { count })}</span>
      ))}
    </div>
  );
}
