/**
 * The top of the AI moderation page: whether the checks are on and what they do, what they read and what they do not,
 * how much they checked lately, and (small) how much of the day's limit is used.
 */
import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { LocalTime } from '@/components/LocalTime';
import { cardClass, linkClass } from '@/components/ui';
import type { Locale } from '@/i18n/config';
import { formatNumber, translateDynamic, type Translator } from '@/i18n/translate';
import type { AiConfigView, AiUsageView } from '@/lib/api/types';
import { smallMoney } from '@/lib/moderation/money';
import { actingCategories } from '@/lib/moderation/results';
import { aiModerationState, formatList, formatMoney, formatPercent, type AiQueueSummary, type VideoReviewMode } from '@al-ummah/shared-types';

export function checksSentence(t: Translator, locale: Locale, config: AiConfigView | null): string {
  if (!config) return t('ai.state.unknown');
  const state = aiModerationState(config);
  if (state !== 'acting') return t(`ai.state.${state}`);
  const { hides, someRecorded } = actingCategories(config);
  const names = hides.map((c) => translateDynamic(t, 'aiCategory', c)).map((name) => (locale === 'en' ? name.toLowerCase() : name));
  const sentence = hides.length ? t('ai.state.actingHides', { categories: formatList(locale, names) }) : t('ai.state.acting');
  return someRecorded ? `${sentence} ${t('ai.state.someRecorded')}` : sentence;
}

export function ChecksState({ config, summary, usage, media, t, locale }: {
  config: AiConfigView | null;
  summary: AiQueueSummary | null;
  usage: AiUsageView | null;
  /** The check of pictures and sound (Videos in review); null when it could not be read */
  media: VideoReviewMode | null;
  t: Translator;
  locale: Locale;
}) {
  const mediaKey = media === null ? 'unknown' : media === 'off' ? 'off' : media === 'shadow' ? 'recording' : 'acting';
  const cap = usage?.dailyNeuronCap;
  return (
    <HelpCard help="moderation.ai-usage" className={`${cardClass} mb-6 space-y-2`} data-testid="ai-state" data-state={config ? aiModerationState(config) : 'unknown'}>
      <p className="text-base font-semibold text-fg" data-testid="ai-state-line">{checksSentence(t, locale, config)}</p>
      <p className="text-fg" data-testid="ai-scope">{t('ai.scope')}</p>
      <p className="text-fg" data-testid="ai-media" data-media={mediaKey}>
        {fillNodes(t(`ai.media.${mediaKey}`), { link: <Link href="/moderation/review" className={`${linkClass} underline`} data-testid="ai-media-link">{t('review.title')}</Link> })}
      </p>
      {summary && (
        <p className="text-sm text-fg-muted" data-testid="ai-summary">
          {summary.checked + summary.notChecked > 0
            ? t('ai.summary', { days: summary.days, checked: summary.checked, passed: summary.passed, found: summary.found, notChecked: summary.notChecked })
            : t('ai.summaryNone', { days: summary.days })}{' '}
          {summary.lastCheckedAt && fillNodes(t('ai.lastCheck'), { time: <LocalTime value={summary.lastCheckedAt} withTime /> })}
        </p>
      )}
      <p className="flex flex-wrap items-baseline gap-x-6 gap-y-1 text-sm text-fg-muted">
        <Link href="/moderation/ai/settings" className={linkClass} data-testid="ai-settings-link">{t('ai.change')}</Link>
        {usage && cap ? (
          <Tip help="moderation.ai-neurons" detail={t('ai.usageToday', { neurons: formatNumber(Math.round(usage.today.neurons), locale), cap: formatNumber(cap, locale), usd: formatMoney(locale, usage.today.usd, 'USD', { maximumFractionDigits: 4 }) })} data-testid="ai-usage">
            {t('ai.usageLine', { percent: formatPercent(locale, Math.min(1, usage.today.neurons / cap)), usd: smallMoney(t, locale, usage.today.usd) })}
          </Tip>
        ) : null}
      </p>
    </HelpCard>
  );
}
