'use client';

/**
 * Costs → Settings → Rates: super admins set the vendor and Cloudflare prices every estimate uses
 * (admin-api PUT /api/costs/rates, audited), at once or from a day, instead of them living in code.
 * The built-in prices and the vendor's announced changes (R2 storage from 2027-03-15) are shown
 * beside them; a price of the admin's own always wins.
 */
import { useId, useState } from 'react';
import { formatDate, formatInteger, formatMoney, type CostRateKey, type CostRatesView } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { saveCostRates } from '@/lib/api/costs';
import { NumberField } from '@/components/forms/NumberField';
import { DateField } from '@/components/DateField';
import { Select } from '@/components/select/Select';
import { fieldClass, secondaryButtonClass } from '@/components/ui';
import { FeedbackLine, useCostAction } from './useCostAction';
import { rateNameKey, ratesByGroup, ratesFormOf, ratesInputOf, rateUnit, type RatesForm, type RatesProblem, type ScheduledRow } from './rates-form';
import { HelpCard } from '@/components/help/HelpCard';
import { SettingsForm, useDraft } from '@/components/settings';

import { Tip } from '@/components/help/Tip';
const EMPTY_ROW = (key: CostRateKey = 'r2_storage_gb'): ScheduledRow => ({ effectiveDate: '', key, value: '', note: '' });

/** What a save would send, to tell a change from the saved rates: an emptied override is no override. */
const ratesKey = (form: RatesForm) => JSON.stringify([Object.entries(form.overrides).filter(([, v]) => (v ?? '').trim() !== '').sort(([a], [b]) => (a < b ? -1 : 1)), form.scheduled]);

export function CostRatesForm({ view }: { view: CostRatesView }) {
  const { t, locale } = useLanguage();
  const ids = useId();
  const { run, busy, feedback, setFeedback } = useCostAction('rates');
  const [form, setForm] = useDraft<RatesForm>('costs-rates', 'form', () => ratesFormOf(view));
  const [draft, setDraft] = useState<ScheduledRow>(() => EMPTY_ROW());
  const [problems, setProblems] = useState<RatesProblem[]>([]);
  const [draftProblem, setDraftProblem] = useState<RatesProblem | null>(null);
  const loc = locale as 'en' | 'ar';

  const name = (k: CostRateKey) => t(rateNameKey(k));
  const unit = (k: CostRateKey) => t(`costs.rates.units.${rateUnit(k)}` as MessageKey);
  const price = (k: CostRateKey, v: number) => (k === 'bunny_regions' ? formatInteger(loc, v) : formatMoney(loc, v, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 8 }).replace(/ /g, '\u00a0'));
  const day = (iso: string) => formatDate(loc, `${iso}T00:00:00Z`, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const problemOf = (field: string) => problems.find((p) => p.field === field);
  const say = (p: RatesProblem | undefined | null) => (p ? t(p.key, p.params) : undefined);

  const setOverride = (k: CostRateKey, v: string) => setForm((f) => ({ ...f, overrides: { ...f.overrides, [k]: v } }));

  function addScheduled() {
    const checked = ratesInputOf({ overrides: {}, scheduled: [draft] });
    if ('problems' in checked) {
      setDraftProblem({ ...checked.problems[0]!, field: 'draft' });
      return;
    }
    setDraftProblem(null);
    setForm((f) => ({ ...f, scheduled: [...f.scheduled, { ...draft, note: draft.note.trim() }].sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : a.effectiveDate > b.effectiveDate ? 1 : 0)) }));
    setDraft(EMPTY_ROW(draft.key));
  }

  async function save(): Promise<boolean> {
    const checked = ratesInputOf(form);
    if ('problems' in checked) {
      setProblems(checked.problems);
      setFeedback({ kind: 'error', text: checked.problems.some((p) => p.key === 'costs.rates.tooMany') ? say(checked.problems.find((p) => p.key === 'costs.rates.tooMany'))! : t('costs.rates.invalid') });
      return false;
    }
    setProblems([]);
    const saved = await run('save', () => saveCostRates(checked.value), () => t('costs.rates.saved'));
    if (saved) setForm(ratesFormOf(saved));
    return saved !== null;
  }

  const groupClass = 'cost-tile space-y-3 p-4';
  const cell = 'text-sm tabular-nums text-fg';
  const updated = view.setting.updatedAt ? t('costs.rates.updatedBy', { name: view.setting.updatedByName ?? view.setting.updatedBy ?? '—', date: day(view.setting.updatedAt.slice(0, 10)) }) : null;

  return (
    <HelpCard help="costs.rates" id="rates" className="cost-panel min-w-0 scroll-mt-24 p-5 sm:p-6" aria-labelledby="costs-rates-title" data-testid="costs-rates">
      <h2 id="costs-rates-title" className="text-lg font-semibold text-fg">{t('costs.rates.title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('costs.rates.note')}</p>
      {updated && <p className="mt-1 text-xs text-fg-muted" data-testid="costs-rates-updated">{updated}</p>}
      <SettingsForm id="costs-rates" dirty={ratesKey(form) !== ratesKey(ratesFormOf(view))} busy={busy !== null} onSave={save} className="mt-4 space-y-5" testId="costs-rates-form">
        {ratesByGroup().map(({ group, keys }) => (
          <fieldset key={group} className={groupClass} data-testid={`costs-rates-group-${group}`}>
            <legend className="mb-1 text-sm font-semibold text-fg">{t(`costs.rates.groups.${group}` as MessageKey)}</legend>
            <div className="hidden gap-3 text-xs font-medium text-fg-muted md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)]" aria-hidden="true">
              <span>{t('costs.rates.colRate')}</span>
              <span>{t('costs.rates.colBuiltIn')}</span>
              <span>{t('costs.rates.colEffective')}</span>
              <span>{t('costs.rates.colOverride')}</span>
            </div>
            <ul className="space-y-3">
              {keys.map((k) => {
                const overridden = (form.overrides[k] ?? '').trim() !== '';
                const err = say(problemOf(`override:${k}`));
                const inputId = `${ids}-o-${k}`;
                return (
                  <li data-setting={`rates.${k}`} key={k} className="grid grid-cols-1 items-center gap-1 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)] md:gap-3" data-testid={`costs-rate-${k}`} data-overridden={overridden}>
                    <div className="min-w-0">
                      <span className="block text-sm font-medium text-fg"><bdi>{name(k)}</bdi></span>
                      <span className="block text-xs text-fg-muted">{unit(k)}</span>
                    </div>
                    <div className={cell}>
                      <span className="text-xs text-fg-muted md:hidden">{t('costs.rates.colBuiltIn')}: </span>
                      <span data-testid={`costs-rate-${k}-default`}>{price(k, view.defaults[k])}</span>
                    </div>
                    <div className={cell}>
                      <span className="text-xs text-fg-muted md:hidden">{t('costs.rates.colEffective')}: </span>
                      <span data-testid={`costs-rate-${k}-effective`}>{price(k, view.effective[k])}</span>
                      {view.effective[k] !== view.defaults[k] && <Tip help="costs.rate-changed" className="ms-1 whitespace-nowrap rounded bg-chip-resolved-bg px-1.5 py-0.5 text-xs font-medium text-chip-resolved-fg">{t('costs.rates.overridden')}</Tip>}
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <NumberField
                          id={inputId}
                          className={`${fieldClass} w-full min-w-0 flex-1 sm:max-w-[12rem]`}
                          value={form.overrides[k] ?? ''}
                          onChange={(e) => setOverride(k, e.target.value)}
                          min={k === 'bunny_regions' ? 1 : 0}
                          max={k === 'bunny_regions' ? 20 : undefined}
                          decimal={k !== 'bunny_regions'}
                          step={k === 'bunny_regions' ? 1 : 'any'}
                          placeholder={price(k, view.defaults[k])}
                          aria-label={t('costs.rates.overrideLabel', { name: name(k), unit: unit(k) })}
                          aria-invalid={err ? true : undefined}
                          aria-describedby={err ? `${inputId}-err` : undefined}
                          data-testid={`costs-rate-${k}-input`}
                        />
                        {overridden && (
                          <button type="button" className={secondaryButtonClass} onClick={() => setOverride(k, '')} aria-label={t('costs.rates.resetLabel', { name: name(k) })} data-testid={`costs-rate-${k}-reset`}>
                            {t('costs.rates.reset')}
                          </button>
                        )}
                      </div>
                      {err && <p id={`${inputId}-err`} className="mt-1 text-xs text-danger-fg">{err}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </fieldset>
        ))}

        <div className={groupClass} data-testid="costs-rates-scheduled">
          <h3 className="text-sm font-semibold text-fg">{t('costs.rates.scheduledTitle')}</h3>
          <p className="text-xs text-fg-muted">{t('costs.rates.scheduledNote')}</p>
          <ul className="space-y-2">
            {view.defaultScheduled.flatMap((s, i) =>
              (Object.entries(s.rates) as [CostRateKey, number][]).map(([k, v]) => (
                <li key={`b-${i}-${k}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm" data-testid="costs-rates-builtin-change" data-key={k} data-date={s.effectiveDate}>
                  <span className="font-medium text-fg tabular-nums">{day(s.effectiveDate)}</span>
                  <span className="text-fg"><bdi>{name(k)}</bdi>: <span className="tabular-nums">{price(k, v)}</span> <span className="text-xs text-fg-muted">{unit(k)}</span></span>
                  <span className="text-xs text-fg-muted">{t('costs.rates.builtIn')} · {k === 'r2_storage_gb' ? t('costs.rates.builtInR2') : s.note}</span>
                </li>
              )),
            )}
            {form.scheduled.length === 0 && <li className="text-sm text-fg-muted" data-testid="costs-rates-none">{t('costs.rates.noneScheduled')}</li>}
            {form.scheduled.map((row, i) => {
              const err = say(problemOf(`scheduled:${i}`));
              return (
                <li key={`s-${i}-${row.key}-${row.effectiveDate}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" data-testid="costs-rates-scheduled-row" data-key={row.key} data-date={row.effectiveDate}>
                  <span className="font-medium text-fg tabular-nums">{row.effectiveDate ? day(row.effectiveDate) : '—'}</span>
                  <span className="text-fg"><bdi>{name(row.key)}</bdi>: <span className="tabular-nums">{Number.isFinite(Number(row.value)) ? price(row.key, Number(row.value)) : row.value}</span> <span className="text-xs text-fg-muted">{unit(row.key)}</span></span>
                  <span className="text-xs text-fg-muted">{t('costs.rates.yours')}{row.note ? <> · <bdi>{row.note}</bdi></> : null}</span>
                  <button
                    type="button"
                    className={`${secondaryButtonClass} ms-auto`}
                    onClick={() => setForm((f) => ({ ...f, scheduled: f.scheduled.filter((_, j) => j !== i) }))}
                    aria-label={t('costs.rates.removeLabel', { name: name(row.key), date: row.effectiveDate ? day(row.effectiveDate) : '—' })}
                    data-testid="costs-rates-scheduled-remove"
                  >
                    {t('costs.rates.remove')}
                  </button>
                  {err && <p className="basis-full text-xs text-danger-fg">{err}</p>}
                </li>
              );
            })}
          </ul>

          <fieldset data-setting="rates.schedule" className="space-y-2 border-t border-border pt-3" data-testid="costs-rates-add">
            <legend className="text-sm font-medium text-fg">{t('costs.rates.addTitle')}</legend>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <div className="min-w-0">
                <label htmlFor={`${ids}-d`} className="block text-xs font-medium text-fg">{t('costs.rates.date')}</label>
                <DateField id={`${ids}-d`} className="mt-1 w-full" value={draft.effectiveDate} onChange={(iso) => setDraft((d) => ({ ...d, effectiveDate: iso ?? '' }))} testId="costs-rates-add-date" />
              </div>
              <div className="min-w-0">
                <label htmlFor={`${ids}-k`} className="block text-xs font-medium text-fg">{t('costs.rates.rate')}</label>
                <Select id={`${ids}-k`} className={`${fieldClass} mt-1 w-full`} value={draft.key} onChange={(e) => setDraft((d) => ({ ...d, key: e.target.value as CostRateKey }))} data-testid="costs-rates-add-key">
                  {ratesByGroup().flatMap(({ keys }) => keys).map((k) => (
                    <option key={k} value={k}>{name(k)}</option>
                  ))}
                </Select>
              </div>
              <div className="min-w-0">
                <label htmlFor={`${ids}-v`} className="block text-xs font-medium text-fg">{t('costs.rates.price')}</label>
                <NumberField id={`${ids}-v`} className={`${fieldClass} mt-1 w-full`} value={draft.value} onChange={(e) => setDraft((d) => ({ ...d, value: e.target.value }))} min={0} decimal step="any" data-testid="costs-rates-add-value" />
              </div>
              <div className="min-w-0">
                <label htmlFor={`${ids}-n`} className="block text-xs font-medium text-fg">{t('costs.rates.noteField')}</label>
                <input id={`${ids}-n`} type="text" maxLength={200} className={`${fieldClass} mt-1 w-full`} value={draft.note} onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))} data-testid="costs-rates-add-note" />
              </div>
            </div>
            {draftProblem && <p role="alert" className="text-xs text-danger-fg" data-testid="costs-rates-add-error">{say(draftProblem)}</p>}
            <button type="button" className={secondaryButtonClass} onClick={addScheduled} data-testid="costs-rates-add-submit">{t('costs.rates.add')}</button>
          </fieldset>
        </div>

        <FeedbackLine feedback={feedback} testId="costs-rates-feedback" />
      </SettingsForm>
    </HelpCard>
  );
}
