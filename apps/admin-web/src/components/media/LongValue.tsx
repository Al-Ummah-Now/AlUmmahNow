'use client';

/**
 * A long technical value (a redacted CDN address, a user agent, a response header) on one line: cut
 * with an ellipsis when it does not fit, the full value as its tooltip (hover or focus) and in full on
 * a tap (TruncatedName), and a Copy button beside it. The page never scrolls sideways.
 */
import { useState } from 'react';
import { TruncatedName } from '@/components/TruncatedName';
import { useLanguage } from '@/i18n/I18nProvider';
import { logger } from '@/lib/logger-client';

export function LongValue({ value, label, testId }: { value: string; label: string; testId?: string }) {
  const { t } = useLanguage();
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex min-w-0 items-center gap-2 font-mono text-xs text-fg" data-testid={testId}>
      <span className="min-w-0 flex-1">
        <TruncatedName name={value} testId={testId ? `${testId}-value` : undefined} />
      </span>
      <button
        type="button"
        className="shrink-0 rounded px-1 font-sans text-xs text-link hover:underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        aria-label={t('playbackFailures.copyLabel', { name: label })}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch (error) {
            logger.warn('[playback-failures] Could not copy a value', { error: error instanceof Error ? error.message : String(error) });
          }
        }}
        data-testid={testId ? `${testId}-copy` : undefined}
      >
        {copied ? t('playbackFailures.copied') : t('playbackFailures.copy')}
      </button>
      <span className="sr-only" aria-live="polite">{copied ? t('playbackFailures.copied') : ''}</span>
    </span>
  );
}
