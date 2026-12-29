'use client';

import { useId, useState } from 'react';
import { CAPTION_LANGUAGE_CODES, type CaptionTargetLanguage } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { fieldClass, secondaryButtonClass } from '@/components/ui';
import { Select } from '@/components/select/Select';
import { formatNumber } from '@/i18n/translate';

/** A language's name in the page's language ("French", «الفرنسية»), the code when Intl can't say. */
export function languageName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

const iconButton =
  'inline-flex h-9 w-9 items-center justify-center rounded border border-border text-fg hover:bg-surface-2 aun-disabled-icon focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

/**
 * The languages captions may be translated into, in Studio's order: each automatic (translated
 * after every machine transcript and import) or on request only. Add, remove and reorder.
 */
export function TargetLanguages({ value, onChange, disabled }: { value: CaptionTargetLanguage[]; onChange: (next: CaptionTargetLanguage[]) => void; disabled: boolean }) {
  const { t, locale } = useLanguage();
  const ids = useId();
  const missing = CAPTION_LANGUAGE_CODES.filter((c) => !value.some((l) => l.code === c));
  const [adding, setAdding] = useState('');
  const pick = adding && missing.includes(adding) ? adding : (missing[0] ?? '');

  const move = (i: number, by: -1 | 1) => {
    const next = [...value];
    const [item] = next.splice(i, 1);
    next.splice(i + by, 0, item!);
    onChange(next);
  };

  return (
    <div data-testid="target-languages">
      {value.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="target-languages-empty">{t('captionSettings.languagesEmpty')}</p>
      ) : (
        <ol className="divide-y divide-border rounded border border-border">
          {value.map((l, i) => {
            const name = languageName(l.code, locale);
            return (
              <li data-setting-exempt="part of caption-translation.languages" key={l.code} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2" data-testid={`target-language-${l.code}`} data-auto={String(l.auto)}>
                <span className="w-6 text-sm tabular-nums text-fg-muted">{formatNumber(i + 1, locale)}</span>
                <span className="min-w-0 flex-1 text-fg sm:min-w-28">
                  <bdi>{name}</bdi> <span className="font-mono text-xs text-fg-muted" dir="ltr">{l.code}</span>
                </span>
                {/* On a phone the control takes a line of its own (its label never cut, "On request only" at 390 px); the buttons stay beside the name */}
                <span className="order-last w-full sm:order-none sm:w-44">
                <label className="sr-only" htmlFor={`${ids}-${l.code}-mode`}>{t('captionSettings.languageMode', { language: name })}</label>
                <Select
                  id={`${ids}-${l.code}-mode`}
                  className={`${fieldClass} w-full`}
                  value={l.auto ? 'auto' : 'demand'}
                  disabled={disabled}
                  onChange={(e) => onChange(value.map((x) => (x.code === l.code ? { ...x, auto: e.target.value === 'auto' } : x)))}
                  data-testid={`target-language-${l.code}-mode`}
                >
                  <option value="demand">{t('captionSettings.languageOnDemand')}</option>
                  <option value="auto">{t('captionSettings.languageAuto')}</option>
                </Select>
                </span>
                <span className="flex gap-1">
                  <button type="button" className={iconButton} disabled={disabled || i === 0} onClick={() => move(i, -1)} aria-label={t('captionSettings.languageUp', { language: name })} data-testid={`target-language-${l.code}-up`}>
                    <span aria-hidden="true">↑</span>
                  </button>
                  <button type="button" className={iconButton} disabled={disabled || i === value.length - 1} onClick={() => move(i, 1)} aria-label={t('captionSettings.languageDown', { language: name })} data-testid={`target-language-${l.code}-down`}>
                    <span aria-hidden="true">↓</span>
                  </button>
                  <button type="button" className={iconButton} disabled={disabled} onClick={() => onChange(value.filter((x) => x.code !== l.code))} aria-label={t('captionSettings.languageRemove', { language: name })} data-testid={`target-language-${l.code}-remove`}>
                    <span aria-hidden="true">×</span>
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {missing.length > 0 && (
        <div className="mt-3 flex flex-wrap items-end gap-2">
          <div data-setting-exempt="part of caption-translation.languages">
            <label className="block text-sm font-medium text-fg" htmlFor={`${ids}-add`}>{t('captionSettings.languageAddLabel')}</label>
            <Select id={`${ids}-add`} className={`${fieldClass} mt-1 w-48`} value={pick} disabled={disabled} onChange={(e) => setAdding(e.target.value)} data-testid="target-language-add-select">
              {missing.map((c) => (
                <option key={c} value={c}>{languageName(c, locale)}</option>
              ))}
            </Select>
          </div>
          <button type="button" className={secondaryButtonClass} disabled={disabled || !pick} onClick={() => { onChange([...value, { code: pick, auto: false }]); setAdding(''); }} data-testid="target-language-add">
            {t('captionSettings.languageAdd')}
          </button>
        </div>
      )}
    </div>
  );
}
