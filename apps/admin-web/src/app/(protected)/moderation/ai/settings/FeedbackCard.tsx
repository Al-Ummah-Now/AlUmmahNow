'use client';

/**
 * How often the AI is right, per category and language, and the limits the answers suggest. Apply only fills in the
 * form (the page's one Save stores it); nothing changes by itself.
 */
import { AI_FEEDBACK_LANGUAGES, formatFixed, formatNumber, type AiFeedbackCategory, type AiFeedbackView } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { HelpCard } from '@/components/help/HelpCard';
import { RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { cardClass, linkClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { effectivePolicy, type Policies } from './policy-groups';

export function FeedbackCard({ view, policies, readOnly, onApply }: { view: AiFeedbackView; policies: Policies; readOnly: boolean; onApply: (category: string, threshold: number) => void }) {
  const { t, locale } = useLanguage();
  const yesNo = view.categories.some((c) => c.advice === 'yes_no');

  const advice = (c: AiFeedbackCategory) => {
    const name = translateDynamic(t, 'aiCategory', c.category);
    if (c.suggestion) {
      const { current, suggested, avoided, of } = c.suggestion;
      const applied = effectivePolicy(c.category, policies).threshold === suggested;
      return (
        <div className="mt-3 border-s-4 border-accent ps-3" data-testid="ai-suggestion">
          <p className="font-medium text-fg">{t('ai.feedback.suggested', { suggested: formatFixed(locale, suggested, 2), current: formatFixed(locale, current, 2) })}</p>
          <p className="mt-1 text-fg-muted">{t('ai.feedback.effect', { avoided, of })}</p>
          {!readOnly && !applied && (
            <button type="button" className={`${secondaryButtonClass} mt-2 px-3 py-1.5 text-sm max-md:min-h-11 max-md:w-full`} aria-label={t('ai.feedback.applyLabel', { category: name })} onClick={() => onApply(c.category, suggested)} data-testid="ai-suggestion-apply">
              {t('ai.feedback.apply')}
            </button>
          )}
          {!readOnly && applied && <p role="status" className="mt-2 text-fg" data-testid="ai-suggestion-applied">{t('ai.feedback.applied')}</p>}
        </div>
      );
    }
    const text =
      c.advice === 'few' ? t('ai.feedback.few', { count: view.minAnswers - c.total.answers })
      : c.advice === 'child_safety' || c.advice === 'never_right' || c.advice === 'nothing_to_gain' ? t(`ai.feedback.${c.advice}`)
      : c.advice === 'yes_no' && c.total.answers >= view.minAnswers && c.total.wrong > c.total.right ? t('ai.feedback.oftenWrong')
      : null;
    return text && <p className="mt-2 text-fg-muted" data-testid="ai-feedback-advice">{text}</p>;
  };

  return (
    <HelpCard help="moderation.ai-feedback" id={settingAnchorId('ai-moderation-feedback')} className={`relative ${cardClass} ${SETTING_SECTION_CLASS}`} data-testid="ai-feedback">
      <h2 className="mb-1 font-semibold text-fg">{t('ai.feedback.title')}</h2>
      <p className="mb-4 text-sm text-fg-muted">
        {fillNodes(t('ai.feedback.intro'), { all: <Link href="/moderation/ai?tab=all" className={`${linkClass} underline`}>{t('ai.tabs.all')}</Link> })}
      </p>
      {view.categories.length === 0 ? (
        <p className="text-fg" data-testid="ai-feedback-empty">{t('ai.feedback.empty')}</p>
      ) : (
        <ul className="divide-y divide-border border-y border-border">
          {view.categories.map((c) => (
            <li key={c.category} className="py-4 text-sm" data-testid="ai-feedback-row" data-category={c.category}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h3 className="text-base font-medium text-fg">{translateDynamic(t, 'aiCategory', c.category)}</h3>
                <p className="text-base text-fg" data-testid="ai-feedback-right">{c.total.answers ? t('ai.feedback.right', { right: c.total.right, total: c.total.answers }) : t('ai.feedback.noAnswers')}</p>
              </div>
              <ul className="mt-1 flex flex-wrap gap-x-6 gap-y-1 text-fg-muted">
                {AI_FEEDBACK_LANGUAGES.filter((l) => c.languages[l].answers > 0).map((l) => (
                  <li key={l} data-testid={`ai-feedback-${l}`}>{t('ai.feedback.language', { language: translateDynamic(t, 'aiLanguage', l), right: c.languages[l].right, total: c.languages[l].answers })}</li>
                ))}
                {c.total.missed > 0 && <li data-testid="ai-feedback-missed">{t('ai.feedback.missed', { count: formatNumber(locale, c.total.missed) })}</li>}
              </ul>
              {advice(c)}
            </li>
          ))}
        </ul>
      )}
      {yesNo && <p className="mt-3 text-sm text-fg-muted" data-testid="ai-feedback-yes-no">{t('ai.feedback.yesNo')}</p>}
      <RelatedSettings settingId="ai-moderation-feedback" />
    </HelpCard>
  );
}
