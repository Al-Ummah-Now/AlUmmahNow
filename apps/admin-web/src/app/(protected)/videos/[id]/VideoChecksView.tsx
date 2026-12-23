/**
 * The two checks of one video, a line each: its title and description (AI moderation), and its picture and sound
 * (Videos in review). They know nothing of each other, so neither ever speaks for the other.
 */
import type { ReactNode } from 'react';
import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { Chip, SectionCard, type ChipTone } from '@/components/content/parts';
import { LocalTime } from '@/components/LocalTime';
import { linkClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import { translateDynamic, type MessageKey, type Translator } from '@/i18n/translate';
import { findingCategoryLabel } from '@/lib/review-labels';
import { formatList, isolateText, type VideoChecks, type VideoMediaCheck, type VideoTextCheck } from '@al-ummah/shared-types';

const TEXT_TONE: Record<VideoTextCheck['state'], ChipTone> = { passed: 'good', flagged: 'warn', not_checked: 'neutral' };
const MEDIA_TONE: Record<VideoMediaCheck['state'], ChipTone> = { not_checked: 'neutral', checking: 'info', passed: 'good', held: 'warn', recorded: 'warn', failed: 'warn', approved: 'good', rejected: 'bad', senior: 'warn' };

export function VideoChecksView({ checks, t, locale }: { checks: VideoChecks | null; t: Translator; locale: Locale }) {
  const nameOf = (check: VideoTextCheck | VideoMediaCheck) => check[`by_name_${locale}`] ?? check.by_name;
  const when = (key: MessageKey, at: string, name?: string) => fillNodes(t(key), { time: <LocalTime value={at} withTime />, ...(name ? { name } : {}) });
  const line = (id: string, label: string, tone: ChipTone, state: string, details: ReactNode[], link: { href: string; label: string } | null) => (
    <li className="space-y-1" data-testid={`video-check-${id}`}>
      <p className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">{label}:</span>
        <Chip help="videos.checks" tone={tone} testId={`video-check-${id}-state`}>{state}</Chip>
      </p>
      {details.filter(Boolean).map((detail, i) => <p key={i} className="text-sm text-fg-muted">{detail}</p>)}
      {link && <p className="text-sm"><Link href={link.href} className={linkClass} data-testid={`video-check-${id}-link`}>{link.label}</Link></p>}
    </li>
  );

  const textLine = (c: VideoTextCheck) =>
    line('text', t('videoChecks.text'), TEXT_TONE[c.state], t(`videoChecks.textState.${c.state}`), [
      c.why && t(`videoChecks.why.${c.why}`),
      // The AI said nothing about what it missed; the line about the person names the reason
      c.category && c.handled !== 'missed' && translateDynamic(t, 'aiReason', c.category),
      c.waiting && t('videoChecks.waiting'),
      c.handled && t(`ai.handled.${c.handled}`, { name: isolateText(nameOf(c) ?? t('videoChecks.aReviewer')), reason: translateDynamic(t, 'aiCategory', c.category ?? '') }),
      c.at && when('videoChecks.byCheck', c.at),
    ], c.signalId ? { href: `/moderation/ai/${encodeURIComponent(c.signalId)}`, label: t('videoChecks.openText') } : null);

  const mediaLine = (c: VideoMediaCheck) => {
    const decided = c.state === 'approved' || c.state === 'rejected';
    const found = c.categories.map((category) => findingCategoryLabel(t, category));
    return line('media', t('videoChecks.media'), MEDIA_TONE[c.state], t(`videoChecks.mediaState.${c.state}`), [
      c.why && t(`videoChecks.why.${c.why}`),
      c.state === 'held' && c.holdCause && translateDynamic(t, 'review.holdCause', c.holdCause),
      found.length > 0 && formatList(locale, found),
      c.reasonCode && translateDynamic(t, 'review.reasonCodes', c.reasonCode),
      c.state === 'held' && t('videoChecks.waiting'),
      c.state === 'recorded' && t('videoChecks.recordedOnly'),
      c.at && (decided ? when('videoChecks.byPerson', c.at, nameOf(c) ?? t('videoChecks.aReviewer')) : when(c.state === 'checking' ? 'videoChecks.since' : 'videoChecks.byCheck', c.at)),
    ], c.reviewId ? { href: `/moderation/review/${encodeURIComponent(c.reviewId)}`, label: t('videoChecks.openMedia') } : null);
  };

  return (
    <SectionCard help="videos.checks" title={t('videoChecks.title')} id="video-checks" testId="video-checks">
      {checks ? (
        <>
          <ul className="space-y-4">
            {textLine(checks.text)}
            {mediaLine(checks.media)}
          </ul>
          <p className="mt-4 text-sm text-fg-muted">{t('videoChecks.hint')}</p>
        </>
      ) : (
        <p className="text-fg-muted" data-testid="video-checks-failed">{t('videoChecks.failed')}</p>
      )}
    </SectionCard>
  );
}
