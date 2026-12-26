/**
 * The top of Videos in review: whether the check of picture and sound is on and what it does, what it did today and
 * what that cost, and, while it is off, that titles and descriptions are a separate check.
 */
import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { cardClass, linkClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import { formatDuration, type Translator } from '@/i18n/translate';
import type { ReviewStatsView } from '@/lib/api/review';
import { smallMoney } from '@/lib/moderation/money';
import { joinMeta } from '@al-ummah/shared-types';

export function ReviewState({ stats, opensAi, t, locale }: { stats: ReviewStatsView; /** The admin may open AI moderation */ opensAi: boolean; t: Translator; locale: Locale }) {
  const { today, mode, textChecks } = stats;
  const waiting = (stats.open.in_review ?? 0) + (stats.open.appealed ?? 0);
  const off = mode === 'off';
  return (
    <HelpCard help="moderation.review-state" className={`${cardClass} space-y-2`} data-testid="review-state" data-mode={mode}>
      {mode && <p className="text-base font-semibold text-fg" data-testid="review-state-line">{t(off && stats.allowedHere === false ? 'review.state.offHere' : `review.state.${mode}`)}</p>}
      {off && textChecks && textChecks !== 'off' && (
        <p className="text-fg" data-testid="review-text-still">
          {opensAi ? fillNodes(t('review.textStill'), { link: <Link href="/moderation/ai" className={`${linkClass} underline`}>{t('ai.title')}</Link> }) : t('review.textStillPlain')}
        </p>
      )}
      {today && (
        <div className="text-fg" data-testid="review-today" data-checked={today.checked}>
          {today.checked === 0 ? (
            <p>{t('review.todayNone')}</p>
          ) : (
            <>
              <p>
                {joinMeta(locale, [
                  t('review.todayVideos', { count: today.videos }),
                  today.checked > today.videos && t('review.todayOthers', { count: today.checked - today.videos }),
                  t('review.todayPassed', { count: today.passed }),
                  // While the checks only record, nothing is held
                  t(mode === 'shadow' ? 'review.todayFound' : 'review.todayHeld', { count: today.held }),
                  t('review.todayFailed', { count: today.failed }),
                ])}
              </p>
              <p data-testid="review-cost">{t('review.cost', { usd: smallMoney(t, locale, stats.todayCostUsd) })}</p>
            </>
          )}
        </div>
      )}
      <p className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-fg-muted" data-testid="review-stats">
        <span>{t('review.statsOpen', { count: waiting })}</span>
        {stats.queueMinutes !== null && <span>{t('review.statsQueue', { time: formatDuration(stats.queueMinutes * 60, locale) })}</span>}
        {today && <span data-testid="review-last-check">{today.lastCheckedAt ? fillNodes(t('review.lastCheck'), { time: <LocalTime value={today.lastCheckedAt} withTime /> }) : t('review.neverChecked')}</span>}
        {today && today.checked > 0 && <span data-testid="review-resets">{fillNodes(t('review.resets'), { time: <LocalTime value={today.resetsAt} timeOnly /> })}</span>}
      </p>
      {stats.shadow14d.checked > 0 && mode === 'shadow' && (
        <p className="text-sm text-fg-muted">{t('review.statsShadow', { checked: stats.shadow14d.checked, held: stats.shadow14d.wouldHold, nsfw: stats.shadow14d.nsfw })}{!!stats.shadow14d.noAnswer && <span data-testid="review-no-answer">{t('common.sep')}{t('review.statsNoAnswer', { count: stats.shadow14d.noAnswer })}</span>}</p>
      )}
      <p className="text-sm"><Link href="/moderation/review/settings" className={linkClass} data-testid="review-settings-link">{t('review.changeState')}</Link></p>
    </HelpCard>
  );
}
