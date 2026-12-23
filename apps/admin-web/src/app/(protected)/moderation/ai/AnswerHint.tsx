/** One line under "The AI is right" and "The AI is wrong": what an answer does. */
import Link from '@/components/AppLink';
import { fillNodes } from '@/components/audit/fill';
import { linkClass } from '@/components/ui';
import type { Translator } from '@/i18n/translate';
import { settingHref } from '@/components/settings/anchor';
import { isChildSafetyCategory } from '@al-ummah/shared-types';

export function AnswerHint({ category = null, t, className = '' }: { category?: string | null; t: Translator; className?: string }) {
  if (category && isChildSafetyCategory(category)) return <p className={`text-sm text-fg-muted ${className}`} data-testid="ai-answer-hint">{t('ai.answerHintChild')}</p>;
  return (
    <p className={`text-sm text-fg-muted ${className}`} data-testid="ai-answer-hint">
      {fillNodes(t('ai.answerHint'), { limits: <Link href={settingHref('ai-moderation-feedback')} className={`${linkClass} underline`}>{t('ai.answerHintLimits')}</Link> })}
    </p>
  );
}
