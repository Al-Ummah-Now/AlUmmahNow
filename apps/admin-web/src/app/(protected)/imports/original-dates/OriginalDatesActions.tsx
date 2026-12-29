'use client';

/** The steps of "Use original dates": check, apply (with or without the dates a person chose), undo. */
import { useState } from 'react';
import type { OriginalDatesRun } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { ActionFeedback, ConfirmButton, useContentAction } from '@/components/content/actions';
import { smallButtonClass } from '@/components/content/parts';
import { primaryButtonClass } from '@/components/ui';
import { applyOriginalDates, checkOriginalDates, undoOriginalDates } from '@/lib/api/imports';
import { originalDatesSteps } from './model';

export function OriginalDatesActions({ channelId, batchId, run }: { channelId: string; batchId: string | null; run: OriginalDatesRun | null }) {
  const { t } = useLanguage();
  const { run: act, busy, error, message } = useContentAction();
  const [includeChosen, setIncludeChosen] = useState(false);
  const steps = originalDatesSteps(run);
  const count = (run?.counts.change ?? 0) + (includeChosen ? (run?.chosenChangeable ?? 0) : 0);
  const check = () => void act('check', () => checkOriginalDates(channelId, batchId));

  return (
    <div className="space-y-3">
      <ActionFeedback error={error} message={message} testId="original-dates-feedback" />
      {steps.apply && run!.chosenChangeable > 0 && (
        <label data-setting-exempt="a choice of one run, never saved" className="flex items-start gap-2 text-sm text-fg max-w-prose">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
            checked={includeChosen}
            onChange={(e) => setIncludeChosen(e.target.checked)}
            data-testid="original-dates-include-chosen"
          />
          <span>{t('imports.originalDates.includeChosen', { count: run!.chosenChangeable })}</span>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-3">
        {steps.apply && count > 0 && (
          <ConfirmButton
            primary
            label={t('imports.originalDates.apply', { count })}
            title={t('imports.originalDates.applyTitle')}
            body={t('imports.originalDates.applyBody', { count })}
            confirmLabel={t('imports.originalDates.applyConfirm')}
            busy={busy === 'apply'}
            disabled={!!busy}
            testId="original-dates-apply"
            onConfirm={() => act('apply', () => applyOriginalDates(run!.id, includeChosen))}
          />
        )}
        {steps.undo && (
          <ConfirmButton
            label={t('imports.originalDates.undo')}
            title={t('imports.originalDates.undoTitle')}
            body={t('imports.originalDates.undoBody', { count: run!.changed })}
            confirmLabel={t('imports.originalDates.undo')}
            busy={busy === 'undo'}
            disabled={!!busy}
            testId="original-dates-undo"
            onConfirm={() => act('undo', () => undoOriginalDates(run!.id))}
          />
        )}
        {steps.check && (
          <button type="button" className={run ? smallButtonClass : primaryButtonClass} disabled={!!busy} onClick={check} data-testid="original-dates-check">
            {busy === 'check' ? t('content.working') : t(run ? 'imports.originalDates.checkAgain' : 'imports.originalDates.check')}
          </button>
        )}
      </div>
    </div>
  );
}
