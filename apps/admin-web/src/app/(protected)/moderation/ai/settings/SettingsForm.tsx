'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { AI_DAILY_NEURON_CAP_RANGE, DEFAULT_MODERATION_DAILY_NEURON_CAP, DEFAULT_LIVE_CHAT_SHARE, parseDigits, type AiFeedbackView, type ModerationCategoryPolicy } from '@al-ummah/shared-types';
import { updateAiConfig } from '@/lib/api/admin';
import type { AiConfigView } from '@/lib/api/types';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, cardClass, fieldClass, primaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { NumberField } from '@/components/forms/NumberField';
import { FeedbackCard } from './FeedbackCard';
import { PolicyGroups } from './PolicyGroups';
import { PageSave, RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';

import { HelpCard } from '@/components/help/HelpCard';
type Policy = Partial<ModerationCategoryPolicy>;

/** `feedback` is null when it could not be read: the settings work without it. */
export function SettingsForm({ initial, feedback }: { initial: AiConfigView; feedback: AiFeedbackView | null }) {
  const router = useRouter();
  const { t } = useLanguage();
  const readOnly = !initial.canEdit;
  const [enabled, setEnabled] = useState(initial.enabled);
  const [cap, setCap] = useState(String(initial.dailyNeuronCap ?? ''));
  const [share, setShare] = useState(String(Math.round((initial.liveChatShare ?? DEFAULT_LIVE_CHAT_SHARE) * 100)));
  const [extensions, setExtensions] = useState(initial.extensionsEnabled);
  const [policies, setPolicies] = useState<Record<string, Policy>>(initial.policies as Record<string, Policy>);
  const [changed, setChanged] = useState<Record<string, Policy>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // One or more categories at once (a row, or a group's bulk setter)
  const setPolicy = (patches: Record<string, Policy>) => {
    setPolicies((p) => {
      const next = { ...p };
      for (const [category, patch] of Object.entries(patches)) next[category] = { ...p[category], ...patch };
      return next;
    });
    setChanged((c) => {
      const next = { ...c };
      for (const [category, patch] of Object.entries(patches)) next[category] = { ...c[category], ...patch };
      return next;
    });
    setSaved(false);
  };

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    const capNumber = Number(parseDigits(cap));
    const shareNumber = Number(parseDigits(share));
    try {
      const result = await updateAiConfig({
        enabled,
        extensionsEnabled: extensions,
        ...(cap !== '' && Number.isFinite(capNumber) ? { dailyNeuronCap: Math.round(capNumber) } : {}),
        ...(share !== '' && Number.isFinite(shareNumber) ? { liveChatShare: Math.round(shareNumber) / 100 } : {}),
        ...(Object.keys(changed).length ? { policies: changed } : {}),
      });
      if (!result.ok) {
        logger.warn('[ai-moderation] Config save failed', { status: result.status });
        setError(result.status === 400 ? result.error : t(result.status === 409 ? 'ai.limitTooHigh' : 'ai.actionFailed'));
        return;
      }
      setChanged({});
      setSaved(true);
      router.refresh();
    } catch (e) {
      logger.error('[ai-moderation] Config save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('ai.actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string, label: string, hint: string, value: boolean, onChange: (v: boolean) => void) => (
    <label data-setting={`ai-moderation-caps.${id}`} htmlFor={id} className="flex items-start gap-3">
      <input id={id} type="checkbox" checked={value} disabled={readOnly} onChange={(e) => { onChange(e.target.checked); setSaved(false); }} className="mt-1 h-4 w-4" data-testid={id} />
      <span>
        <span className="block font-medium text-fg">{label}</span>
        <span className="block text-sm text-fg-muted">{hint}</span>
      </span>
    </label>
  );

  return (
    <div className="space-y-6">
      {readOnly && <p className="text-fg-muted" data-testid="ai-config-readonly">{t('ai.readOnly')}</p>}

      <HelpCard help="moderation.ai-caps" id={settingAnchorId('ai-moderation-caps')} className={`${cardClass} ${SETTING_SECTION_CLASS} space-y-4`}>
        {toggle('ai-enabled-toggle', t('ai.killSwitch'), t('ai.killSwitchHint'), enabled, setEnabled)}
        {toggle('ai-extensions-toggle', t('ai.extensions'), t('ai.extensionsHint'), extensions, setExtensions)}
        <label data-setting="ai-moderation-caps.dailyCap" className="block">
          <span className="block font-medium text-fg">{t('ai.dailyCap')}</span>
          <NumberField min={AI_DAILY_NEURON_CAP_RANGE.min} max={AI_DAILY_NEURON_CAP_RANGE.max} step={1000} value={cap} disabled={readOnly} onChange={(e) => { setCap(e.target.value); setSaved(false); }} className={`${fieldClass} mt-1 w-48`} dir="ltr" data-testid="ai-cap" />
          <span className="block text-sm text-fg-muted mt-1">{t('ai.dailyCapHint')}</span>
          <span className="block text-sm text-fg-muted mt-1" data-testid="ai-cap-range">{t('ai.dailyCapRange', { min: AI_DAILY_NEURON_CAP_RANGE.min, max: AI_DAILY_NEURON_CAP_RANGE.max, default: DEFAULT_MODERATION_DAILY_NEURON_CAP })}</span>
        </label>
        <label data-setting="ai-moderation-caps.liveChatShare" className="block">
          <span className="block font-medium text-fg">{t('ai.liveChatShare')}</span>
          <NumberField min={0} max={100} step={5} value={share} disabled={readOnly} onChange={(e) => { setShare(e.target.value); setSaved(false); }} className={`${fieldClass} mt-1 w-48`} dir="ltr" data-testid="ai-live-chat-share" />
          <span className="block text-sm text-fg-muted mt-1">{t('ai.liveChatShareHint')}</span>
        </label>
        <RelatedSettings settingId="ai-moderation-caps" />
      </HelpCard>

      {feedback && <FeedbackCard view={feedback} policies={policies} readOnly={readOnly} onApply={(category, threshold) => setPolicy({ [category]: { threshold } })} />}

      <HelpCard help="moderation.ai-policies" id={settingAnchorId('ai-moderation-policies')} className={`relative ${cardClass} ${SETTING_SECTION_CLASS}`}>
        <PolicyGroups policies={policies} readOnly={readOnly} onChange={setPolicy} />
        <RelatedSettings settingId="ai-moderation-policies" />
      </HelpCard>

      {!readOnly && (
        <PageSave>
          {error && <ErrorAlert testId="ai-config-save-error">{error}</ErrorAlert>}
          <div className="flex items-center gap-4">
          <button type="button" onClick={save} disabled={busy} aria-busy={busy} className={primaryButtonClass} data-testid="ai-config-save">
            {busy ? t('ai.working') : t('ai.save')}
          </button>
          {saved && <span role="status" className="text-fg-muted" data-testid="ai-config-saved">{t('ai.saved')}</span>}
          {!saved && Object.keys(changed).length > 0 && (
            <span className="text-fg-muted" data-testid="ai-config-unsaved">{t('ai.unsaved', { count: Object.keys(changed).length })}</span>
          )}
          </div>
        </PageSave>
      )}
    </div>
  );
}
