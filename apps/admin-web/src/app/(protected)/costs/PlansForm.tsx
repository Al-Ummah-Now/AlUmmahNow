'use client';

import { useId } from 'react';
import { useLanguage } from '@/i18n/I18nProvider';
import { saveCostPlans } from '@/lib/api/costs';
import type { CostPlanKey, CostPlanState } from '@/lib/api/costs-types';
import { Select } from '@/components/select/Select';
import { cardClass, fieldClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { SettingsForm, useDraft } from '@/components/settings';
import { FeedbackLine, useCostAction } from './useCostAction';

type Choice = 'on' | 'off' | 'detected';
const KEYS: CostPlanKey[] = ['workers_paid', 'r2_paid'];
const choiceOf = (p: CostPlanState): Choice => (p.source !== 'admin' ? 'detected' : p.on ? 'on' : 'off');

/** Costs › Rates: super admins say which paid plans the account is on; "as Cloudflare says" hands a plan back to the collector's read. */
export function PlansForm({ plans }: { plans: Record<CostPlanKey, CostPlanState> }) {
  const { t } = useLanguage();
  const ids = useId();
  const { run, busy, feedback } = useCostAction('plans');
  const [form, setForm] = useDraft<Record<CostPlanKey, Choice>>('costs-plans', 'form', { workers_paid: choiceOf(plans.workers_paid), r2_paid: choiceOf(plans.r2_paid) });
  async function save(): Promise<boolean> {
    const body = Object.fromEntries(KEYS.map((k) => [k, form[k] === 'detected' ? null : form[k] === 'on'])) as Record<CostPlanKey, boolean | null>;
    return (await run('save', () => saveCostPlans(body), () => t('costs.ledger.plans.saved'))) !== null;
  }
  return (
    <HelpCard help="costs.plans" id="costs-plans-setting" className={cardClass} aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg">{t('costs.ledger.plans.title')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('costs.ledger.plans.superAdminNote')}</p>
    <SettingsForm id="costs-plans" dirty={KEYS.some((k) => form[k] !== choiceOf(plans[k]))} busy={busy !== null} onSave={save} className="mt-4 space-y-3" testId="costs-plans-form">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {KEYS.map((k) => (
          <div data-setting={`costs-plans-setting.${k}`} key={k} className="min-w-0">
            <label htmlFor={`${ids}-${k}`} className="block text-sm font-medium text-fg">{t(`costs.ledger.plans.keys.${k}`)}</label>
            <Select id={`${ids}-${k}`} className={`${fieldClass} mt-1 w-full`} value={form[k]} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value as Choice }))} data-testid={`costs-plans-${k}`}>
              <option value="detected">{t('costs.ledger.plans.choiceDetected')}</option>
              <option value="on">{t('costs.ledger.plans.choiceOn')}</option>
              <option value="off">{t('costs.ledger.plans.choiceOff')}</option>
            </Select>
          </div>
        ))}
      </div>
      <FeedbackLine feedback={feedback} testId="costs-plans-feedback" />
    </SettingsForm>
    </HelpCard>
  );
}
