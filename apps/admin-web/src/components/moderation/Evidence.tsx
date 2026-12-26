/** Shared by the review page and AI moderation: flagged words inside their text, and the check's own sentence. No hooks. */
import type { Quoted } from '@/lib/moderation/evidence';
import { inEnglish } from '@/lib/moderation/evidence';
import type { Locale } from '@/i18n/config';
import type { Translator } from '@/i18n/translate';

export function Marked({ children, testId }: { children: string; testId?: string }) {
  return <mark className="rounded bg-chip-pending-bg px-1 font-semibold text-chip-pending-fg box-decoration-clone" data-testid={testId}>{children}</mark>;
}

export function QuotedText({ words, testId }: { words: Quoted; testId?: string }) {
  return <>{words.cutStart && '… '}{words.before}<Marked testId={testId}>{words.quote}</Marked>{words.after}{words.cutEnd && ' …'}</>;
}

export function CheckSaid({ sentence, t, locale, className = '', testId }: { sentence: string; t: Translator; locale: Locale; className?: string; testId: string }) {
  const english = inEnglish(sentence);
  return (
    <p className={`break-words text-sm text-fg ${className}`} data-testid={testId}>
      <span className="text-fg-muted">{t(english && locale === 'ar' ? 'review.flags.saidInEnglish' : 'review.flags.said')}</span> <bdi dir="auto" lang={english ? 'en' : undefined}>{sentence}</bdi>
    </p>
  );
}

/** A flag that was made before the text was changed. */
export function EarlierText({ t, testId }: { t: Translator; testId: string }) {
  return <p className="w-fit rounded border border-border bg-chip-dismissed-bg px-2 py-0.5 text-xs font-medium text-chip-dismissed-fg" data-help-exempt="a whole sentence" data-testid={testId}>{t('review.flags.earlierText')}</p>;
}
