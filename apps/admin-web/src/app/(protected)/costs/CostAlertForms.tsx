'use client';

/**
 * Costs → Alerts: the admin's own alert emails (opt-in, admin-api PUT /api/costs/subscriptions/me)
 * and, for super admins, the alert settings everyone shares (PUT /api/costs/settings), checked
 * here against the same limits admin-api applies (model.ts validateSettingsForm).
 */
import { useId, useState } from 'react';
import { compactNumber, COST_ALERT_DEFAULTS, COST_ALERT_KINDS, numberFormat, RESEND_PLANS, type CostAlertKind, type CostAlertSettings, type ResendPlan } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatCount } from '@/i18n/translate';
import { EmailLanguageChoice, type EmailLanguage } from '@/components/EmailLanguageChoice';
import { fieldClass } from '@/components/ui';
import { saveCostSettings, saveMyCostAlerts } from '@/lib/api/costs';
import type { CostSubscription } from '@/lib/api/costs-types';
import { opsFormats } from '../operations/model';
import { hourName, SETTINGS_LIMITS, settingsToForm, toggleKind, validateSettingsForm, weekdayNames, type SettingsField, type SettingsForm as ThresholdsForm } from './model';
import { FeedbackLine, useCostAction } from './useCostAction';
import { NumberField } from '@/components/forms/NumberField';
import { SettingsForm, useDraft } from '@/components/settings';
import { Select } from '@/components/select/Select';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';

const labelClass = 'block text-sm font-medium text-fg';
const helpClass = 'mt-1 block text-xs text-fg-muted';
const checkClass = 'mt-0.5 size-5 shrink-0 accent-[var(--accent)]';

export function MyCostAlerts({ me, accountEmail, digest }: { me: CostSubscription; accountEmail: string | null; digest: Pick<CostAlertSettings, 'digestEnabled' | 'digestWeekday' | 'digestHour'> }) {
  const { t, locale } = useLanguage();
  const ids = useId();
  const [kinds, setKinds] = useDraft<CostAlertKind[]>('costs-my-alerts', 'kinds', me.kinds);
  const [lang, setLang] = useDraft<EmailLanguage>('costs-my-alerts', 'lang', me.locale);
  const { run, busy, feedback } = useCostAction('alerts');
  const dirty = lang !== me.locale || [...kinds].sort().join() !== [...me.kinds].sort().join();
  const email = me.email ?? accountEmail;
  const help = (k: CostAlertKind) =>
    k === 'digest'
      ? digest.digestEnabled
        ? t('costs.alerts.help.digest', { day: weekdayNames(locale)[digest.digestWeekday] ?? '', hour: hourName(digest.digestHour, locale) })
        : t('costs.alerts.help.digestOff')
      : k === 'capacity'
        ? t('costs.alerts.help.capacity', { pct: numberFormat(locale, { style: 'percent' }).format(0.7), days: numberFormat(locale).format(60) })
        : t(`costs.alerts.help.${k}`);

  async function save(): Promise<boolean> {
    return (await run('save', () => saveMyCostAlerts(kinds, lang), (saved) => (saved.kinds.length ? t('costs.alerts.saved') : t('costs.alerts.savedNone')))) !== null;
  }

  return (
    <HelpCard id="my-alerts" help="costs.my-alerts" className="cost-panel min-w-0 p-5 sm:p-6" aria-labelledby="costs-my-alerts-title" data-testid="costs-my-alerts">
      <h2 id="costs-my-alerts-title" className="text-lg font-semibold text-fg">{t('costs.alerts.title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('costs.alerts.note')}</p>
      {email && (
        <Tip as="p" help="costs.alerts-email" className="cost-pill cost-pill-wrap mt-3 max-w-full" data-testid="costs-alerts-email">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 shrink-0 text-fg-muted" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18v12H3zM3 7l9 6 9-6" />
          </svg>
          <span className="min-w-0 break-words text-fg">{t('costs.alerts.to', { email })}</span>
        </Tip>
      )}
      <SettingsForm id="costs-my-alerts" dirty={dirty} busy={busy !== null} onSave={save} className="mt-4 space-y-4" testId="costs-my-alerts-form">
        <fieldset>
          <legend className={`${labelClass} mb-2`}>{t('costs.alerts.legend')}</legend>
          <ul className="space-y-2">
            {COST_ALERT_KINDS.map((k) => (
              <li data-setting={`my-alerts.${k}`} key={k}>
                <label className="cost-tile flex cursor-pointer items-start gap-3 p-3 hover:bg-surface-hover">
                  <input
                    type="checkbox"
                    className={checkClass}
                    checked={kinds.includes(k)}
                    onChange={(e) => setKinds((current) => toggleKind(current, k, e.target.checked))}
                    aria-describedby={`${ids}-${k}-help`}
                    data-testid={`costs-kind-${k}`}
                  />
                  <span>
                    <span className="block font-medium text-fg">{t(`costs.alerts.kinds.${k}`)}</span>
                    <span id={`${ids}-${k}-help`} className="block text-xs text-fg-muted">{help(k)}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        <div data-setting="my-alerts.language">
          <EmailLanguageChoice value={lang} onChange={setLang} testId="costs-alerts-locale" />
        </div>
        <FeedbackLine feedback={feedback} testId="costs-alerts-feedback" />
      </SettingsForm>
    </HelpCard>
  );
}

/** Arabic digits and «،» for a list typed as "50, 80, 100" (readLevels reads both forms back). */
const arabicList = (v: string) => v.replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]!).replace(/,\s*/g, '، ');

function ThresholdField({ field, label, help, placeholder, value, error, onChange, step, ids, list = false }: { field: SettingsField; label: string; help?: string; placeholder?: string; value: string; error?: string; onChange: (v: string) => void; step: string; ids: string; list?: boolean }) {
  const { locale } = useLanguage();
  const id = `${ids}-${field}`;
  const describedBy = [help ? `${id}-help` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;
  // Labels of one row end on the same line, so the inputs line up when one label wraps
  const labelCls = `${labelClass} sm:flex sm:min-h-10 sm:items-end`;
  if (list) {
    // A list of numbers: a number field drops the separators ("50, 80, 100" read as "50.80100")
    return (
      <div data-setting={`thresholds.${field}`}>
        <label htmlFor={id} className={labelCls}>{label}</label>
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={locale === 'ar' ? arabicList(value) : value}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={`${fieldClass} mt-1 w-full tabular-nums ${error ? 'border-invalid-border' : ''}`}
          data-testid={`costs-threshold-${field}`}
        />
        {help && <span id={`${id}-help`} className={helpClass}>{help}</span>}
        {error && <span id={`${id}-error`} className="mt-1 block text-xs text-danger-fg" data-testid={`costs-threshold-${field}-error`}>{error}</span>}
      </div>
    );
  }
  return (
    <div data-setting={`thresholds.${field}`}>
      <label htmlFor={id} className={labelCls}>{label}</label>
      {/* Whole numbers where the step is 1 (days); decimals everywhere else (money, factors) */}
      <NumberField decimal={step !== '1'}
        id={id}
        dir="ltr"
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        data-step={step}
        // Digits keep their order (dir=ltr) but sit at the start of an Arabic form, as the levels list does
        className={`${fieldClass} mt-1 w-full tabular-nums rtl:text-right ${error ? 'border-invalid-border' : ''}`}
        data-testid={`costs-threshold-${field}`}
      />
      {help && <span id={`${id}-help`} className={helpClass}>{help}</span>}
      {error && <span id={`${id}-error`} className="mt-1 block text-xs text-danger-fg" data-testid={`costs-threshold-${field}-error`}>{error}</span>}
    </div>
  );
}

export function CostThresholds({ settings }: { settings: CostAlertSettings }) {
  const { t, locale } = useLanguage();
  const ids = useId();
  const [form, setForm] = useDraft<ThresholdsForm>('costs-thresholds', 'form', () => settingsToForm(settings));
  const [touched, setTouched] = useState(false);
  const { run, busy, feedback, setFeedback } = useCostAction('settings');
  const { errors } = validateSettingsForm(form);
  const shown = touched ? errors : {};
  const set = <K extends keyof ThresholdsForm>(k: K, v: ThresholdsForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const err = (k: SettingsField) => (shown[k] ? t(shown[k]!.key, shown[k]!.params) : undefined);
  const f = opsFormats(locale);
  const days = weekdayNames(locale);

  async function save(): Promise<boolean> {
    setTouched(true);
    const checked = validateSettingsForm(form);
    if (!checked.value) {
      setFeedback({ kind: 'error', text: t('costs.thresholds.invalid') });
      return false;
    }
    const saved = await run('save', () => saveCostSettings(checked.value!), () => t('costs.thresholds.saved'));
    if (saved) {
      setForm(settingsToForm(saved));
      setTouched(false);
    }
    return saved !== null;
  }

  const planLabel = (p: ResendPlan) => {
    const plan = RESEND_PLANS[p];
    // Compact from 1,000 with the noun agreeing (O38): «٣ آلاف رسالة», "3K emails"
    const emails = locale === 'ar' ? formatCount(plan.included, 'message', 'ar', { compact: true }) : `${compactNumber('en')(plan.included)} emails`;
    return t(`costs.thresholds.plans.${p}`, { price: f.usd(plan.monthlyUsd), emails });
  };

  const groupClass = 'cost-tile space-y-4 p-4';
  const groupTitle = 'mb-1 text-sm font-semibold text-fg';

  return (
    <HelpCard help="costs.thresholds" id="thresholds" className="cost-panel min-w-0 scroll-mt-24 p-5 sm:p-6" aria-labelledby="costs-thresholds-title" data-testid="costs-thresholds">
      <h2 id="costs-thresholds-title" className="text-lg font-semibold text-fg">{t('costs.thresholds.title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('costs.thresholds.note')}</p>
      <SettingsForm id="costs-thresholds" dirty={JSON.stringify(form) !== JSON.stringify(settingsToForm(settings))} busy={busy !== null} onSave={save} className="mt-4 space-y-4" testId="costs-thresholds-form">
        <fieldset className={groupClass}>
          <legend className="sr-only">{t('costs.thresholds.budgetTitle')}</legend>
          <p aria-hidden="true" className={groupTitle}>{t('costs.thresholds.budgetTitle')}</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <ThresholdField ids={ids} field="budgetUsd" label={t('costs.thresholds.budgetUsd')} help={t('costs.thresholds.budgetUsdHelp')} placeholder={t('costs.budget.notSet')} value={form.budgetUsd} error={err('budgetUsd')} onChange={(v) => set('budgetUsd', v)} step="0.01" />
            <ThresholdField ids={ids} field="billingCycleStartDay" label={t('costs.thresholds.billingCycleStartDay')} help={t('costs.thresholds.billingCycleStartDayHelp')} value={form.billingCycleStartDay} error={err('billingCycleStartDay')} onChange={(v) => set('billingCycleStartDay', v)} step="1" />
            <ThresholdField ids={ids} field="budgetLevels" label={t('costs.thresholds.budgetLevels')} help={t('costs.thresholds.budgetLevelsHelp')} value={form.budgetLevels} error={err('budgetLevels')} onChange={(v) => set('budgetLevels', v)} step="1" list />
          </div>
          <label data-setting="thresholds.projectedAlert" className="flex items-start gap-3 text-sm text-fg">
            <input type="checkbox" className={checkClass} checked={form.projectedAlert} onChange={(e) => set('projectedAlert', e.target.checked)} data-testid="costs-threshold-projectedAlert" />
            {t('costs.thresholds.projectedAlert')}
          </label>
        </fieldset>

        <fieldset className={groupClass}>
          <legend className="sr-only">{t('costs.thresholds.spikeTitle')}</legend>
          <p aria-hidden="true" className={groupTitle}>{t('costs.thresholds.spikeTitle')}</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <ThresholdField ids={ids} field="spikeFactor" label={t('costs.thresholds.spikeFactor')} help={t('costs.thresholds.spikeFactorHelp')} value={form.spikeFactor} error={err('spikeFactor')} onChange={(v) => set('spikeFactor', v)} step="0.1" />
            <ThresholdField ids={ids} field="spikeBaselineDays" label={t('costs.thresholds.spikeBaselineDays')} help={t('costs.thresholds.spikeBaselineDaysHelp', { min: SETTINGS_LIMITS.spikeBaselineDays.min, max: SETTINGS_LIMITS.spikeBaselineDays.max, default: COST_ALERT_DEFAULTS.spikeBaselineDays })} value={form.spikeBaselineDays} error={err('spikeBaselineDays')} onChange={(v) => set('spikeBaselineDays', v)} step="1" />
            <ThresholdField ids={ids} field="spikeMinUsd" label={t('costs.thresholds.spikeMinUsd')} help={t('costs.thresholds.spikeMinUsdHelp')} value={form.spikeMinUsd} error={err('spikeMinUsd')} onChange={(v) => set('spikeMinUsd', v)} step="0.1" />
            <ThresholdField ids={ids} field="spikeTotalMinUsd" label={t('costs.thresholds.spikeTotalMinUsd')} help={t('costs.thresholds.spikeTotalMinUsdHelp')} value={form.spikeTotalMinUsd} error={err('spikeTotalMinUsd')} onChange={(v) => set('spikeTotalMinUsd', v)} step="0.1" />
          </div>
        </fieldset>

        <fieldset className={groupClass}>
          <legend className="sr-only">{t('costs.thresholds.digestTitle')}</legend>
          <p aria-hidden="true" className={groupTitle}>{t('costs.thresholds.digestTitle')}</p>
          <label data-setting="thresholds.digestEnabled" className="flex items-start gap-3 text-sm text-fg">
            <input type="checkbox" className={checkClass} checked={form.digestEnabled} onChange={(e) => set('digestEnabled', e.target.checked)} data-testid="costs-threshold-digestEnabled" />
            {t('costs.thresholds.digestEnabled')}
          </label>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div data-setting="thresholds.digestWeekday">
              <label htmlFor={`${ids}-weekday`} className={labelClass}>{t('costs.thresholds.digestWeekday')}</label>
              <Select id={`${ids}-weekday`} value={form.digestWeekday} onChange={(e) => set('digestWeekday', Number(e.target.value))} className={`${fieldClass} mt-1 w-full`} data-testid="costs-threshold-digestWeekday">
                {days.map((name, i) => <option key={i} value={i}>{name}</option>)}
              </Select>
            </div>
            <div data-setting="thresholds.digestHour">
              <label htmlFor={`${ids}-hour`} className={labelClass}>{t('costs.thresholds.digestHour')}</label>
              <Select id={`${ids}-hour`} value={form.digestHour} onChange={(e) => set('digestHour', Number(e.target.value))} className={`${fieldClass} mt-1 w-full`} data-testid="costs-threshold-digestHour">
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourName(h, locale)}</option>)}
              </Select>
            </div>
          </div>
        </fieldset>

        <div data-setting="thresholds.resendPlan" className={groupClass}>
          <label htmlFor={`${ids}-plan`} className={labelClass}>{t('costs.thresholds.resendPlan')}</label>
          <Select id={`${ids}-plan`} value={form.resendPlan} onChange={(e) => set('resendPlan', e.target.value as ResendPlan)} aria-describedby={`${ids}-plan-help`} className={`${fieldClass} w-full`} data-testid="costs-threshold-resendPlan">
            {(Object.keys(RESEND_PLANS) as ResendPlan[]).map((p) => <option key={p} value={p}>{planLabel(p)}</option>)}
          </Select>
          <span id={`${ids}-plan-help`} className={helpClass}>{t('costs.thresholds.resendPlanHelp')}</span>
        </div>

        <FeedbackLine feedback={feedback} testId="costs-thresholds-feedback" />
      </SettingsForm>
    </HelpCard>
  );
}
