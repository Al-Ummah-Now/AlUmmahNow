'use client';

/** What the list and the item of the kids check both show: the state as a chip, why it waits, and one reason with its evidence. */
import { formatClock, kidsReasonText, type KidsCheckState, type KidsReason, type KidsWaitReason } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { Chip, type ChipTone } from '@/components/content/parts';
import { linkClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';

const TONE: Record<KidsCheckState, ChipTone> = { waiting: 'info', suitable: 'good', not_suitable: 'bad', needs_person: 'warn', failed: 'bad' };

/** Waiting for a transcript is a state of its own: another job is at work for it. */
export function KidsStateChip({ state, waitReason, large = false }: { state: KidsCheckState; waitReason: KidsWaitReason | null; large?: boolean }) {
  const { t } = useLanguage();
  return (
    <Chip tone={TONE[state]} help="moderation.kids-state" large={large} testId="kids-state">
      {state === 'waiting' && waitReason === 'transcript' ? t('kidsCheck.stateTranscript') : t(`kidsCheck.state.${state}`)}
    </Chip>
  );
}

/** The caption job that writes down what is said. No link for an admin who may not open it. */
export function KidsTranscriptJob({ href, className = '' }: { href: string | null; className?: string }) {
  const { t } = useLanguage();
  return href && <Link href={href} className={`${linkClass} ${className}`} data-testid="kids-transcript-job">{t('kidsCheck.transcriptJob')}</Link>;
}

/** The words that show it, where they are, and when they are said. `onSeek`: the time is a button that moves the player. */
export function KidsReasonLine({ reason, onSeek }: { reason: KidsReason; onSeek?: (ms: number) => void }) {
  const { t, locale } = useLanguage();
  const at = reason.atMs === undefined ? null : formatClock(locale, Math.floor(reason.atMs / 1000));
  return (
    <div data-testid="kids-reason" data-code={reason.code} data-level={reason.level}>
      <p className="font-medium text-fg">{kidsReasonText(reason.code)[locale]}</p>
      {(reason.source || at) && (
        <p className="mt-0.5 text-sm text-fg-muted">
          {reason.source && t(`kidsCheck.source.${reason.source}`)}
          {at && (
            <>
              {' '}
              {onSeek ? (
                <button type="button" onClick={() => onSeek(reason.atMs!)} className="rounded text-link underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" aria-label={t('kidsCheck.playAt', { time: at })} data-testid="kids-reason-time">
                  <bdi dir="ltr">{at}</bdi>
                </button>
              ) : (
                <bdi dir="ltr">{at}</bdi>
              )}
            </>
          )}
        </p>
      )}
      {reason.quote && (
        <blockquote className="mt-1 border-s-2 border-border ps-3 text-sm text-fg" data-testid="kids-reason-quote">
          <bdi>{reason.quote}</bdi>
        </blockquote>
      )}
    </div>
  );
}
