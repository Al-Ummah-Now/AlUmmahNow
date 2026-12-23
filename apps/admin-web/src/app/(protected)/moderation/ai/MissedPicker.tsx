'use client';

/** What the AI missed in a text it let through: a person picks what is wrong with it. */
import { useId, useState } from 'react';
import { AI_MISSED_CATEGORIES, type AiMissedCategory } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { Select } from '@/components/select/Select';
import { fieldClass } from '@/components/ui';
import { smallButtonClass } from '@/components/content/parts';

export function MissedPicker({ busy, onSave, onCancel }: { busy: boolean; onSave: (category: AiMissedCategory) => void; onCancel?: () => void }) {
  const { t } = useLanguage();
  const id = useId();
  const [category, setCategory] = useState('');
  const button = `${smallButtonClass} max-md:min-h-11 max-md:flex-1`;
  return (
    <div className="flex flex-col gap-2 rounded border border-border p-3" data-testid="ai-missed-picker">
      <label htmlFor={id} className="text-sm font-medium text-fg">{t('ai.missed.question')}</label>
      {/* Floating: the results table cuts off a list that reaches out of it, which a short table's last row does */}
      <Select floating id={id} value={category} disabled={busy} onChange={(e) => setCategory(e.target.value)} className={`${fieldClass} w-full min-w-0`} data-testid="ai-missed-category">
        <option value="">{t('ai.missed.choose')}</option>
        {AI_MISSED_CATEGORIES.map((c) => <option key={c} value={c}>{translateDynamic(t, 'aiCategory', c)}</option>)}
      </Select>
      <p className="text-sm text-fg-muted">{t('ai.missed.hint')} {t('ai.missed.childSafety')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy || !category} aria-busy={busy} onClick={() => onSave(category as AiMissedCategory)} data-testid="ai-missed-confirm">{busy ? t('ai.working') : t('ai.missed.confirm')}</button>
        {onCancel && <button type="button" className={button} disabled={busy} onClick={onCancel} data-testid="ai-missed-cancel">{t('common.cancel')}</button>}
      </div>
    </div>
  );
}
