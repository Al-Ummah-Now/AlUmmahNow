import { linkClass } from '@/components/ui';

/**
 * The stored (English, technical) words behind a localized line (#2198): a reason, a title or a
 * Retry's result as the reporter wrote it, for a search in the logs.
 */
export function RawDetails({ label, text, testId = 'raw-details' }: { label: string; text: string; testId?: string }) {
  return (
    <details className="mt-1 text-xs" data-testid={testId}>
      <summary className={`${linkClass} cursor-pointer w-fit`}>{label}</summary>
      <p className="mt-1 text-fg-muted break-words font-mono" dir="ltr" style={{ textAlign: 'left' }}>{text}</p>
    </details>
  );
}
