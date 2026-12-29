'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { parseDigits, VIDEO_REVIEW_MODES, type ReviewReadiness, type VideoReviewSettings, type VideoReviewThresholds } from '@al-ummah/shared-types';
import { updateReviewSettings } from '@/lib/api/review';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass, primaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { ConfirmDialog } from '@/components/content/actions';
import { needLine } from '@/lib/review-readiness';
import { NumberField } from '@/components/forms/NumberField';
import { PageSave, RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';

import { HelpCard } from '@/components/help/HelpCard';
const THRESHOLDS: Array<keyof VideoReviewThresholds> = ['autoApproveRisk', 'nsfwClear', 'nsfwScreen', 'nsfwHit', 'escalate', 'textFlag'];

export function ReviewSettingsForm({ initial, canEdit }: { initial: VideoReviewSettings; canEdit: boolean }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const [s, setS] = useState(initial);
  const [busy, setBusy] = useState(false);
  /** Holding was chosen before the check has shown that it is right often enough */
  const [notReady, setNotReady] = useState<ReviewReadiness | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // An older admin-api does not know it: then it is neither shown nor sent
  const keepsExamples = initial.exampleRetentionDays !== undefined;
  /** The number to go back to from "as long as it is on the site" */
  const [exampleDays, setExampleDays] = useState(initial.exampleRetentionDays ?? 30);
  const num = (v: string) => (v === '' ? NaN : Number(parseDigits(v)));

  const save = async (confirmNotReady = false) => {
    if (!canEdit) return;
    setBusy(true);
    setMessage(null);
    setNotReady(null);
    const r = await updateReviewSettings({ mode: s.mode, etaMinutes: s.etaMinutes, dailyBudgetUsd: s.dailyBudgetUsd, mediaRetentionDays: s.mediaRetentionDays, thresholds: s.thresholds, ...(keepsExamples && !Number.isNaN(s.exampleRetentionDays) ? { exampleRetentionDays: s.exampleRetentionDays } : {}) }, confirmNotReady);
    setBusy(false);
    if (!r.ok && r.notReady) return setNotReady(r.notReady);
    if (!r.ok) {
      logger.warn('[review] Settings not saved', { status: r.status });
      setMessage({ ok: false, text: t('review.settings.failed') });
      return;
    }
    if (r.data) setS(r.data.settings);
    setMessage({ ok: true, text: t('review.settings.saved') });
    router.refresh();
  };

  return (
    <>
    <HelpCard as="form" help="moderation.review-settings" id={settingAnchorId('review-settings')} className={`${cardClass} ${SETTING_SECTION_CLASS} max-w-2xl space-y-5`} onSubmit={(e) => { e.preventDefault(); void save(); }} data-testid="review-settings">
      {/* Read-only for moderators and reviewers: a disabled fieldset disables every control in it */}
      <fieldset disabled={!canEdit} className="min-w-0 space-y-5">
      <fieldset data-setting="review-settings.mode" className="space-y-2">
        <legend className="font-semibold text-fg">{t('review.settings.mode')}</legend>
        {VIDEO_REVIEW_MODES.map((mode) => (
          <label key={mode} className="flex items-center gap-2 text-fg">
            <input type="radio" name="review-mode" value={mode} checked={s.mode === mode} onChange={() => setS({ ...s, mode })} data-testid={`review-mode-${mode}`} />
            {translateDynamic(t, 'review.settings.modes', mode)}
          </label>
        ))}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-3">
        <label data-setting="review-settings.eta" className="space-y-1 text-sm text-fg">
          <span className="block">{t('review.settings.eta')}</span>
          <NumberField min={1} max={1440} value={s.etaMinutes} onChange={(e) => setS({ ...s, etaMinutes: num(e.target.value) })} className={`${fieldClass} w-full`} />
        </label>
        <label data-setting="review-settings.budget" className="space-y-1 text-sm text-fg">
          <span className="block">{t('review.settings.budget')}</span>
          <NumberField min={0} step={0.5} value={s.dailyBudgetUsd} onChange={(e) => setS({ ...s, dailyBudgetUsd: num(e.target.value) })} className={`${fieldClass} w-full`} />
        </label>
        <label data-setting="review-settings.retention" className="space-y-1 text-sm text-fg">
          <span className="block">{t('review.settings.retention')}</span>
          <NumberField min={1} max={365} value={s.mediaRetentionDays} onChange={(e) => setS({ ...s, mediaRetentionDays: num(e.target.value) })} className={`${fieldClass} w-full`} />
        </label>
      </div>
      {keepsExamples && (
        <fieldset className="space-y-2" data-testid="review-examples">
          <legend className="font-semibold text-fg">{t('review.settings.examples')}</legend>
          <p id="review-examples-hint" className="max-w-prose text-sm text-fg-muted">{t('review.settings.examplesHint')}</p>
          <label data-setting="review-settings.exampleDays" className="block space-y-1 text-sm text-fg">
            <span className="block">{t('review.settings.exampleDays')}</span>
            <NumberField min={1} max={365} required={s.exampleRetentionDays !== null} disabled={s.exampleRetentionDays === null} value={exampleDays} onChange={(e) => { setExampleDays(num(e.target.value)); setS({ ...s, exampleRetentionDays: num(e.target.value) }); }} aria-describedby="review-examples-hint" className={`${fieldClass} w-full sm:w-40`} data-testid="review-example-days" />
          </label>
          <label data-setting="review-settings.examplesKeep" className="flex min-h-11 items-center gap-3 text-sm text-fg">
            <input type="checkbox" className="size-5 shrink-0" checked={s.exampleRetentionDays === null} onChange={(e) => setS({ ...s, exampleRetentionDays: e.target.checked ? null : exampleDays })} data-testid="review-examples-keep" />
            {t('review.settings.examplesKeep')}
          </label>
        </fieldset>
      )}
      <fieldset className="space-y-2">
        <legend className="font-semibold text-fg">{t('review.settings.thresholds')}</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {THRESHOLDS.map((key) => (
            <label data-setting={`review-settings.${key}`} key={key} className="space-y-1 text-sm text-fg">
              <span className="block">{translateDynamic(t, 'review.settings.threshold', key)}</span>
              <NumberField min={0} max={1} step={0.01} value={s.thresholds[key]} onChange={(e) => setS({ ...s, thresholds: { ...s.thresholds, [key]: num(e.target.value) } })} className={`${fieldClass} w-full`} data-testid={`review-threshold-${key}`} />
            </label>
          ))}
        </div>
      </fieldset>
      </fieldset>
      <RelatedSettings settingId="review-settings" />
      {canEdit && (
        <PageSave>
          {message && (message.ok ? <p role="status" className="text-fg">{message.text}</p> : <ErrorAlert>{message.text}</ErrorAlert>)}
          <button type="submit" disabled={busy} className={primaryButtonClass} data-testid="review-settings-save">{t('review.settings.save')}</button>
        </PageSave>
      )}
    </HelpCard>
    {notReady && (
      <ConfirmDialog
        open
        testId="review-not-ready"
        title={t('review.ready.askTitle')}
        body={t('review.ready.askBody')}
        bullets={notReady.needs.filter((n) => !n.ok).map((n) => needLine(t, locale, n))}
        confirmLabel={t('review.ready.askConfirm')}
        onCancel={() => setNotReady(null)}
        onConfirm={() => void save(true)}
      />
    )}
    </>
  );
}
