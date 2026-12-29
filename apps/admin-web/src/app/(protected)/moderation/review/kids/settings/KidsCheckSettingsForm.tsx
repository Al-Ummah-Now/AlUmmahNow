'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { AI_DAILY_NEURON_CAP_RANGE, DEFAULT_KIDS_CHECK_DAILY_NEURON_CAP, formatMoney, parseDigits } from '@al-ummah/shared-types';
import { NumberField } from '@/components/forms/NumberField';
import { HelpCard } from '@/components/help/HelpCard';
import { Switch } from '@/components/Switch';
import { PageSave, RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { ErrorAlert, cardClass, fieldClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { updateKidsCheckSettings } from '@/lib/api/kids-check';
import type { KidsCheckSettingsView } from '@/lib/api/kids-check-types';
import { reportError } from '@/lib/errors/reporter';

export function KidsCheckSettingsForm({ initial }: { initial: KidsCheckSettingsView }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const [enabled, setEnabled] = useState(initial.config.enabled);
  const [cap, setCap] = useState(String(initial.config.dailyNeuronCap));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const { usage, canManage } = initial;
  const n = (v: number) => formatNumber(v, locale);

  async function save() {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const number = Number(parseDigits(cap));
      const r = await updateKidsCheckSettings({ enabled, ...(cap.trim() !== '' && Number.isFinite(number) ? { dailyNeuronCap: Math.round(number) } : {}) });
      if (!r.ok) {
        if (r.status >= 500) reportError(new Error(r.error), { shown: true, status: r.status, extra: { action: 'kids-check-settings' } });
        setError(r.status === 400 ? t('ai.dailyCapRange', { min: AI_DAILY_NEURON_CAP_RANGE.min, max: AI_DAILY_NEURON_CAP_RANGE.max, default: DEFAULT_KIDS_CHECK_DAILY_NEURON_CAP }) : t('kidsCheck.settings.failed'));
        return;
      }
      setSaved(true);
      router.refresh();
    } catch (e) {
      reportError(e, { shown: true, extra: { action: 'kids-check-settings' } });
      setError(t('kidsCheck.settings.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard as="form" help="moderation.kids-settings" id={settingAnchorId('kids-check-settings')} className={`${cardClass} ${SETTING_SECTION_CLASS} max-w-2xl space-y-5`} onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate data-testid="kids-settings">
      {!canManage && <p className="text-fg-muted" data-testid="kids-settings-read-only">{t('kidsCheck.settings.readOnly')}</p>}
      <fieldset disabled={!canManage} className="min-w-0 space-y-5">
        <Switch setting="kids-check-settings.enabled" label={t('kidsCheck.settings.enabled')} help={t('kidsCheck.settings.enabledHint')} checked={enabled} disabled={!canManage} onChange={(on) => { setEnabled(on); setSaved(false); }} testId="kids-settings-enabled" />
        <label data-setting="kids-check-settings.cap" className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-fg">{t('kidsCheck.settings.cap')}</span>
          <NumberField min={AI_DAILY_NEURON_CAP_RANGE.min} max={AI_DAILY_NEURON_CAP_RANGE.max} step={1000} value={cap} onChange={(e) => { setCap(e.target.value); setSaved(false); }} className={`${fieldClass} max-w-xs`} data-testid="kids-settings-cap" />
          <span className="text-fg-muted">{t('kidsCheck.settings.capHint')}</span>
        </label>
      </fieldset>
      <p className="text-sm text-fg-muted" data-testid="kids-settings-usage">
        {t('kidsCheck.settings.usage', { calls: n(usage.calls), neurons: n(Math.round(usage.neurons)), usd: formatMoney(locale, usage.usd, 'USD', { maximumFractionDigits: 4 }) })}
      </p>
      <RelatedSettings settingId="kids-check-settings" />
      {canManage && (
        <PageSave>
          {error && <ErrorAlert testId="kids-settings-save-error">{error}</ErrorAlert>}
          {saved && <p role="status" className="text-sm text-fg">{t('kidsCheck.settings.saved')}</p>}
          <button type="submit" className={primaryButtonClass} disabled={busy} data-testid="kids-settings-save">{t('kidsCheck.settings.save')}</button>
        </PageSave>
      )}
    </HelpCard>
  );
}
