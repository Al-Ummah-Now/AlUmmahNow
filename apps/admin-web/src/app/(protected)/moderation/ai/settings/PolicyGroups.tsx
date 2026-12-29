'use client';

/**
 * The AI moderation categories, grouped (Safety S1-S14, Community, Spam and scams). Each group folds away
 * behind a header that sums it up ("12 of 14 on · Shadow · Flag · 2 changed") and opens to compact rows
 * plus a bulk setter for the whole group. A category whose value differs from the seed default is marked,
 * shows the default and can be reset. Works from phone width up and right to left.
 */
import { useState } from 'react';
import { DEFAULT_MODERATION_POLICIES, LLAMA_GUARD_CATEGORIES, formatFixed, type ModerationCategory, type ModerationCategoryPolicy } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic, type MessageKey } from '@/i18n/translate';
import { fieldClass, secondaryButtonClass } from '@/components/ui';
import { NumberField } from '@/components/forms/NumberField';
import { Select } from '@/components/select/Select';
import { Tip } from '@/components/help/Tip';
import { POLICY_GROUPS, bulkPatches, canHide, changedFields, effectivePolicy, summarize, type BulkPatch, type GroupKey, type PolicyGroup, type Policies } from './policy-groups';

type Policy = Partial<ModerationCategoryPolicy>;

export interface PolicyGroupsProps {
  policies: Policies;
  readOnly: boolean;
  onChange: (patches: Record<string, Policy>) => void;
  /** Groups open at first (tests and deep links); none by default, so the page starts short. */
  initialOpen?: readonly GroupKey[];
}

const GROUP_TITLE: Record<GroupKey, MessageKey> = { safety: 'ai.groupSafety', community: 'ai.groupCommunity', spam: 'ai.groupSpam' };
const GROUP_HINT: Record<GroupKey, MessageKey> = { safety: 'ai.groupSafetyHint', community: 'ai.groupCommunityHint', spam: 'ai.groupSpamHint' };

const smallSelect = `${fieldClass} w-full min-w-0 py-1.5 text-sm`;
const isCode = (category: string) => Object.hasOwn(LLAMA_GUARD_CATEGORIES, category);

export function PolicyGroups({ policies, readOnly, onChange, initialOpen = [] }: PolicyGroupsProps) {
  const { t } = useLanguage();
  const [open, setOpen] = useState<Set<GroupKey>>(() => new Set(initialOpen));
  const setAll = (value: boolean) => setOpen(value ? new Set(POLICY_GROUPS.map((g) => g.key)) : new Set());
  const allOpen = open.size === POLICY_GROUPS.length;

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <h2 className="font-semibold text-fg">{t('ai.policiesTitle')}</h2>
        <button type="button" className={`${secondaryButtonClass} py-1.5 px-3 text-sm`} onClick={() => setAll(!allOpen)} aria-expanded={allOpen} data-testid="ai-groups-toggle-all">
          {allOpen ? t('ai.collapseAll') : t('ai.expandAll')}
        </button>
      </div>
      <p className="text-sm text-fg-muted mb-3">{t('ai.enforceWarning')}</p>
      {/* Why only two categories offer Hide (spec M2): said once, above the groups */}
      <div className="mb-4 border-s-4 border-accent ps-3 py-1" data-testid="ai-auto-hide-explain">
        <p className="text-sm font-medium text-fg">{t('ai.autoHideExplain')}</p>
        <p className="text-sm text-fg-muted mt-1">{t('ai.autoHideDetail')}</p>
      </div>

      <div className="divide-y divide-border border-y border-border">
        {POLICY_GROUPS.map((group) => (
          <GroupSection
            key={group.key}
            group={group}
            policies={policies}
            readOnly={readOnly}
            onChange={onChange}
            open={open.has(group.key)}
            onToggle={(value) =>
              setOpen((current) => {
                const next = new Set(current);
                if (value) next.add(group.key);
                else next.delete(group.key);
                return next;
              })
            }
          />
        ))}
      </div>
    </div>
  );
}

function GroupSection({ group, policies, readOnly, onChange, open, onToggle }: { group: PolicyGroup; policies: Policies; readOnly: boolean; onChange: PolicyGroupsProps['onChange']; open: boolean; onToggle: (open: boolean) => void }) {
  const { t } = useLanguage();
  const summary = summarize(group, policies);
  const word = (prefix: string, value: string | null) => (value === null ? null : value === 'mixed' ? t('ai.groupMixed') : translateDynamic(t, prefix, value));
  const parts = [
    summary.on === 0 ? t('ai.groupAllOff') : t('ai.groupOn', { on: summary.on, total: summary.total }),
    word('aiMode', summary.mode),
    word('aiAction', summary.action),
  ].filter(Boolean);
  const bodyId = `ai-group-${group.key}`;

  return (
    <details
      open={open}
      onToggle={(e) => {
        const now = (e.currentTarget as HTMLDetailsElement).open;
        if (now !== open) onToggle(now);
      }}
      className="group"
      data-testid="ai-policy-group"
      data-group={group.key}
      data-open={String(open)}
    >
      <summary
        className="flex min-h-12 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 py-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded [&::-webkit-details-marker]:hidden"
        aria-controls={bodyId}
        data-testid="ai-policy-group-summary"
      >
        <span aria-hidden="true" className="inline-block text-fg-muted transition-transform group-open:rotate-90 rtl:-scale-x-100">▸</span>
        <span className="font-medium text-fg">{t(GROUP_TITLE[group.key])}</span>
        <span className="text-sm text-fg-muted" data-testid="ai-policy-group-state">{parts.join(' · ')}</span>
        {summary.changed > 0 && (
          <span className="text-sm font-medium text-accent" data-testid="ai-policy-group-changed">
            {t('ai.groupChanged', { count: summary.changed })}
          </span>
        )}
      </summary>

      <div id={bodyId} className="pb-4">
        <p className="text-sm text-fg-muted mb-3">{t(GROUP_HINT[group.key])}</p>
        {!readOnly && <BulkBar group={group} onChange={onChange} />}
        {/* Column names, from md; below it each control carries its own */}
        <div aria-hidden="true" className="hidden md:grid md:grid-cols-[minmax(0,1fr)_4rem_8rem_6rem_9rem_5rem] md:gap-3 px-3 pb-1 text-xs text-fg-muted">
          <span>{t('ai.colCategory')}</span>
          <span>{t('ai.colEnabled')}</span>
          <span>{t('ai.colMode')}</span>
          <span>{t('ai.colThreshold')}</span>
          <span>{t('ai.colAction')}</span>
          <span />
        </div>
        <ul className="space-y-1">
          {group.categories.map((category) => (
            <PolicyRow key={category} category={category} policy={effectivePolicy(category, policies)} readOnly={readOnly} onChange={onChange} />
          ))}
        </ul>
      </div>
    </details>
  );
}

/** One setting for every category of the group: picked, applied, and the menu goes back to "Choose…". */
function BulkBar({ group, onChange }: { group: PolicyGroup; onChange: PolicyGroupsProps['onChange'] }) {
  const { t } = useLanguage();
  const hideable = group.categories.some(canHide);
  const apply = (patch: BulkPatch) => onChange(bulkPatches(group, patch));
  const label = (key: MessageKey) => `${t('ai.bulkTitle')}: ${t(key)}`;
  return (
    <fieldset className="mb-3 grid grid-cols-1 gap-2 rounded border border-dashed border-border p-3 sm:grid-cols-3" data-testid="ai-bulk" data-group={group.key}>
      <legend className="px-1 text-xs text-fg-muted">{t('ai.bulkTitle')}</legend>
      <label className="flex flex-col gap-1 text-xs text-fg-muted">
        {t('ai.bulkEnabled')}
        <Select aria-label={label('ai.bulkEnabled')} value="" onChange={(e) => e.target.value && apply({ enabled: e.target.value === 'on' })} className={smallSelect} data-testid="ai-bulk-enabled">
          <option value="">{t('ai.bulkChoose')}</option>
          <option value="on">{t('ai.bulkOn')}</option>
          <option value="off">{t('ai.bulkOff')}</option>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-fg-muted">
        {t('ai.bulkMode')}
        <Select aria-label={label('ai.bulkMode')} value="" onChange={(e) => e.target.value && apply({ mode: e.target.value as 'shadow' | 'enforce' })} className={smallSelect} data-testid="ai-bulk-mode">
          <option value="">{t('ai.bulkChoose')}</option>
          <option value="shadow">{t('aiMode.shadow')}</option>
          <option value="enforce">{t('aiMode.enforce')}</option>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-fg-muted">
        {t('ai.bulkAction')}
        <Select aria-label={label('ai.bulkAction')} value="" onChange={(e) => e.target.value && apply({ action: e.target.value as 'none' | 'flag' | 'hide' })} className={smallSelect} data-testid="ai-bulk-action">
          <option value="">{t('ai.bulkChoose')}</option>
          <option value="none">{t('aiAction.none')}</option>
          <option value="flag">{t('aiAction.flag')}</option>
          {hideable && <option value="hide">{t('aiAction.hide')}</option>}
        </Select>
      </label>
    </fieldset>
  );
}

function PolicyRow({ category, policy, readOnly, onChange }: { category: ModerationCategory; policy: ModerationCategoryPolicy; readOnly: boolean; onChange: PolicyGroupsProps['onChange'] }) {
  const { t, locale } = useLanguage();
  const name = translateDynamic(t, 'aiCategory', category);
  const changed = changedFields(category, policy);
  const base = DEFAULT_MODERATION_POLICIES[category];
  const hideable = canHide(category);
  // The threshold as typed, so "0." can become "0.75"; the policy gets the number once it is one
  const [threshold, setThreshold] = useState<string | null>(null);
  const set = (patch: Policy) => onChange({ [category]: patch });
  const label = (key: MessageKey) => `${name}: ${t(key)}`;
  const defaultOf = (field: 'enabled' | 'mode' | 'threshold' | 'action') =>
    changed.includes(field) ? (
      <span className="mt-0.5 block text-xs text-fg-subtle" data-testid="ai-policy-default" data-field={field}>
        {t('ai.defaultIs', {
          value:
            field === 'threshold' ? formatFixed(locale, base.threshold, 2) : field === 'enabled' ? (base.enabled ? t('ai.defaultOn') : t('ai.defaultOff')) : translateDynamic(t, field === 'mode' ? 'aiMode' : 'aiAction', base[field]),
        })}
      </span>
    ) : null;
  const small = (key: MessageKey) => <span aria-hidden="true" className="mb-1 block text-xs text-fg-muted md:hidden">{t(key)}</span>;

  return (
    <li
      data-setting={`ai-moderation-policies.${category}`}
      className={`grid grid-cols-2 items-start gap-x-3 gap-y-2 rounded px-3 py-2 md:grid-cols-[minmax(0,1fr)_4rem_8rem_6rem_9rem_5rem] md:items-center ${changed.length ? 'border-s-4 border-accent bg-surface-2' : 'border-s-4 border-transparent'} ${policy.enabled ? '' : 'opacity-70'}`}
      data-testid="ai-policy-row"
      data-category={category}
      data-changed={String(changed.length > 0)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-fg">{name}</span>
        {/* The code is its own chip, isolated so an Arabic name and the Latin code never run together */}
        {isCode(category) && (
          <Tip help="moderation.ai-category-code" dir="ltr" className="rounded border border-border px-1.5 py-px font-mono text-xs text-fg-subtle [unicode-bidi:isolate]" data-testid="ai-policy-code">
            {category}
          </Tip>
        )}
        {changed.length > 0 && (
          <Tip help="moderation.ai-policy-changed" className="text-xs font-medium text-accent" data-testid="ai-policy-changed">
            {t('ai.changed')}
          </Tip>
        )}
      </div>
      <div className="flex flex-col items-end md:items-start">
        {small('ai.colEnabled')}
        <input type="checkbox" className="h-5 w-5" aria-label={label('ai.colEnabled')} checked={policy.enabled} disabled={readOnly} onChange={(e) => set({ enabled: e.target.checked })} data-testid="ai-policy-enabled" />
        {defaultOf('enabled')}
      </div>
      <div>
        {small('ai.colMode')}
        <Select aria-label={label('ai.colMode')} value={policy.mode} disabled={readOnly} onChange={(e) => set({ mode: e.target.value as 'shadow' | 'enforce' })} className={smallSelect} data-testid="ai-policy-mode">
          <option value="shadow">{t('aiMode.shadow')}</option>
          <option value="enforce">{t('aiMode.enforce')}</option>
        </Select>
        {defaultOf('mode')}
      </div>
      <div>
        {small('ai.colThreshold')}
        <NumberField
          aria-label={label('ai.colThreshold')}
          min={0}
          max={1}
          step={0.01}
          value={threshold ?? String(policy.threshold)}
          disabled={readOnly}
          onChange={(e) => {
            setThreshold(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value !== '' && Number.isFinite(n) && n >= 0 && n <= 1) set({ threshold: n });
          }}
          onBlur={() => setThreshold(null)}
          className={`${fieldClass} w-full py-1.5 text-sm`}
          dir="ltr"
          data-testid="ai-policy-threshold"
        />
        {defaultOf('threshold')}
      </div>
      <div>
        {small('ai.colAction')}
        <Select aria-label={label('ai.colAction')} value={policy.action} disabled={readOnly} onChange={(e) => set({ action: e.target.value as 'none' | 'flag' | 'hide' })} className={smallSelect} data-testid="ai-policy-action">
          <option value="none">{t('aiAction.none')}</option>
          <option value="flag">{t('aiAction.flag')}</option>
          {hideable && <option value="hide">{t('aiAction.hide')}</option>}
        </Select>
        {defaultOf('action')}
      </div>
      <div className="flex items-end justify-end self-stretch md:self-auto">
        {changed.length > 0 && !readOnly && (
          <button type="button" className="text-sm text-link hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded px-1" aria-label={t('ai.resetDefaultLabel', { category: name })} onClick={() => set({ ...base })} data-testid="ai-policy-reset">
            {t('ai.resetDefault')}
          </button>
        )}
      </div>
    </li>
  );
}
