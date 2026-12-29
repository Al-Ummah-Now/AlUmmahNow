'use client';

import { SecretInput } from '@/components/forms/SecretField';
import { useId, useState } from 'react';
import { QAF_LIMITS, localizeDigits, parseDigits, type QafLimits, type QafSettings } from '@al-ummah/shared-types';
import { cardClass, fieldClass, secondaryButtonClass } from '@/components/ui';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, SettingsForm, settingAnchorId, useDraft } from '@/components/settings';
import { SettingLabel } from '@/components/help/HelpTip';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import type { ActionResult } from '@/lib/api/errors';

import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
const fields = ['userMinute', 'globalMinute', 'userWeek', 'globalWeek'] as const;
type Patch = Partial<QafLimits> & { key?: string | null };

export function QafSetting({ initial, save }: { initial: QafSettings; save: (input: Patch) => Promise<ActionResult<QafSettings>> }) {
  const { t, locale } = useLanguage();
  const id = useId();
  const [settings, setSettings] = useState(initial);
  const display = (values: QafLimits) => Object.fromEntries(fields.map((key) => [key, localizeDigits(locale, values[key])])) as Record<keyof QafLimits, string>;
  const [limits, setLimits] = useDraft('qaf', 'limits', () => display(initial));
  // The key is a secret: plain state, never kept between tabs
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [saved, setSaved] = useState(false);

  async function update(patch: Patch): Promise<boolean> {
    setBusy(true);
    setSaved(false);
    setError(false);
    setInvalid(false);
    try {
      const result = await save(patch);
      if (!result.ok) {
        setInvalid(result.status === 400);
        setError(true);
        return false;
      }
      setKey('');
      setSettings(result.data);
      setLimits(display(result.data));
      setSaved(true);
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const dirty = key !== '' || fields.some((field) => Number(parseDigits(limits[field].trim())) !== settings[field]);

  async function submit(): Promise<boolean> {
    const values = fields.map((field) => [field, Number(parseDigits(limits[field].trim()))] as const);
    if (values.some(([field, value]) => !Number.isInteger(value) || value < 1 || value > QAF_LIMITS[field].max)) {
      setInvalid(true);
      setSaved(false);
      setError(true);
      return false;
    }
    return update({ ...Object.fromEntries(values), ...(key ? { key } : {}) });
  }

  return (
    <HelpCard help="platform-settings.qaf" id={settingAnchorId('platform-qaf')} className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`} aria-labelledby={id} data-testid="qaf-settings">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id={id} className="text-lg font-semibold text-fg">{t('qafSettings.title')}</h2>
          <p className="mt-1 text-sm text-fg-muted">{t('qafSettings.subtitle')}</p>
        </div>
        <Tip help="platform-settings.qaf-status" className={`rounded px-2 py-1 text-sm font-medium ${settings.connected ? 'bg-chip-resolved-bg text-chip-resolved-fg' : 'bg-surface-2 text-fg-muted'}`}>
          {t(settings.connected ? 'qafSettings.connected' : 'qafSettings.notSet')}
        </Tip>
      </div>
      {settings.connected && <dl data-help-exempt="the weekly figure inside this card" className="mb-4 rounded border border-border bg-surface-2 p-3">
        <dt className="text-sm text-fg-muted">{t('qafSettings.weeklyRemaining')}</dt>
        <dd className="text-xl font-semibold text-fg">{formatNumber(settings.weeklyRemaining, locale)}</dd>
        <dd className="mt-1 text-xs text-fg-muted">{t('qafSettings.weeklyHint')}</dd>
      </dl>}
      {settings.blocked && <p role="status" className="mb-4 text-sm text-danger-fg">
        {t(settings.blocked === 'week' ? 'qafSettings.blockedWeek' : 'qafSettings.blockedKey')}
        {settings.weeklyResetAt && <> <LocalTime withTime value={new Date(settings.weeklyResetAt).toISOString()} /></>}
      </p>}
      <SettingsForm id="qaf" dirty={dirty} busy={busy} onSave={submit}>
        <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
          <div data-setting="qaf-settings.key" className="grid gap-1 text-sm text-fg sm:col-span-2">
            <SettingLabel htmlFor={`${id}-key`} helpId="platform.qaf.apiKey" className="font-medium">
              {t('qafSettings.key')}
            </SettingLabel>
            <SecretInput id={`${id}-key`} data-help="platform.qaf.apiKey" dir="ltr" autoComplete="new-password" spellCheck={false} maxLength={256} className={`${fieldClass} w-full max-w-lg`} value={key} onChange={(event) => setKey(event.target.value)} />
            <span className="text-xs text-fg-muted">{t('qafSettings.keyHint')}</span>
          </div>
          {fields.map((field) => <div data-setting={`qaf-settings.${field}`} className="grid gap-1 text-sm text-fg" key={field}>
            <SettingLabel htmlFor={`${id}-${field}`} helpId="platform.qaf.limits" context={t(`qafSettings.${field}`)} className="font-medium">
              {t(`qafSettings.${field}`)}
            </SettingLabel>
            <input id={`${id}-${field}`} data-help="platform.qaf.limits" dir="ltr" className={`${fieldClass} text-left`} inputMode="numeric" maxLength={8} value={limits[field]} onChange={(event) => setLimits((previous) => ({ ...previous, [field]: event.target.value }))} />
            <span className="text-xs text-fg-muted">{t('qafSettings.range', { min: 1, max: QAF_LIMITS[field].max })}</span>
          </div>)}
        </fieldset>
        {error && <p role="alert" className="text-sm text-danger-fg">{t(invalid ? 'qafSettings.invalid' : 'qafSettings.saveFailed')}</p>}
        {saved && <p role="status" className="text-sm text-fg-muted">{t('qafSettings.saved')}</p>}
        {settings.connected && <button type="button" disabled={busy} className={secondaryButtonClass} onClick={() => void update({ key: null })}>{t('qafSettings.clear')}</button>}
      </SettingsForm>
      <RelatedSettings settingId="platform-qaf" />
    </HelpCard>
  );
}
