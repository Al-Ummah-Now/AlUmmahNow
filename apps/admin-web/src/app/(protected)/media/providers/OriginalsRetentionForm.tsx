'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { numberFormat, ORIGINALS_RETENTION_DEFAULTS, ORIGINALS_RETENTION_RANGE, type OriginalsRetention, type OriginalsRetentionView } from '@al-ummah/shared-types';
import { setOriginalsRetention } from '@/lib/api/admin';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { ErrorAlert, fieldClass, primaryButtonClass } from '@/components/ui';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { reportError } from '@/lib/errors/reporter';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { checkRetentionInput, type RetentionInputError } from './limit-form';

const ERROR_KEY: Record<Exclude<RetentionInputError, 'unchanged'>, MessageKey> = {
  retention_range: 'mediaDelivery.originalsErrorRetention',
  max_range: 'mediaDelivery.originalsErrorMax',
  max_below_retention: 'mediaDelivery.originalsErrorMaxBelow',
};

type Field = 'retentionDays' | 'maxDays';

/**
 * Cloudflare R2 settings → Keep upload originals: how long R2 keeps each upload as received
 * (api-videos' daily sweep). Every media reader sees it; super admins change it (audited, Undo in the toast).
 */
export function OriginalsRetentionForm({ initial }: { initial: OriginalsRetentionView | null }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const { run } = useUndoableAction();
  const [view, setView] = useState<OriginalsRetentionView | null>(initial);
  const digits = (n: number) => numberFormat(locale, { useGrouping: false }).format(n);
  const [retentionText, setRetentionText] = useState(initial ? digits(initial.retentionDays) : '');
  const [maxText, setMaxText] = useState(initial ? digits(initial.maxDays) : '');
  const [error, setError] = useState<{ text: string; field: Field | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const ids = { retentionDays: useId(), maxDays: useId(), help: useId(), error: useId() };
  const n = (v: number) => numberFormat(locale).format(v);
  const bounds = { min: n(ORIGINALS_RETENTION_RANGE.min), max: n(ORIGINALS_RETENTION_RANGE.max) };

  const title = <h3 id="originals-retention-title" className="text-base font-semibold text-fg mb-1 mt-6">{t('mediaDelivery.originalsTitle')}</h3>;
  if (!view) {
    return (
      <div data-testid="originals-retention">
        {title}
        <ErrorAlert testId="originals-retention-unavailable">{t('mediaDelivery.originalsUnavailable')}</ErrorAlert>
      </div>
    );
  }

  const canEdit = view.canEdit === true;
  const updated = view.updatedAt ? new Date(view.updatedAt) : null;
  const pair = (v: OriginalsRetention) => ({ retention: n(v.retentionDays), max: n(v.maxDays) });

  const apply = async (next: OriginalsRetention, undo: boolean): Promise<OriginalsRetentionView> => {
    const result = await setOriginalsRetention(next, undo);
    if (!result.ok || !result.data) throw new Error(result.ok ? 'empty answer' : `HTTP ${result.status}: ${result.error}`);
    setView(result.data);
    setRetentionText(digits(result.data.retentionDays));
    setMaxText(digits(result.data.maxDays));
    router.refresh();
    return result.data;
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const checked = checkRetentionInput(retentionText, maxText, view);
    if (!checked.ok) {
      setError({ text: checked.error === 'unchanged' ? t('mediaDelivery.limitUnchanged') : t(ERROR_KEY[checked.error], bounds), field: checked.field });
      return;
    }
    setError(null);
    setSaving(true);
    const before = { retentionDays: view.retentionDays, maxDays: view.maxDays };
    try {
      await run({
        action: () => apply(checked.value, false),
        undo: () => apply(before, true),
        message: (saved) => t('mediaDelivery.originalsSaved', pair(saved)),
        undoneMessage: t('mediaDelivery.originalsUndone', pair(before)),
      });
    } catch (err) {
      reportError(err, { shown: true, extra: { what: 'originals-retention' } });
      setError({ text: t('mediaDelivery.limitErrorSave'), field: null });
    } finally {
      setSaving(false);
    }
  };

  const field = (which: Field, label: MessageKey, value: string, set: (v: string) => void) => (
    <div>
      <label htmlFor={ids[which]} className="block text-sm font-medium text-fg mb-1">{t(label)}</label>
      <input
        id={ids[which]}
        // Text, not type="number": a number field refuses ٠–٩ on an Arabic page
        type="text"
        inputMode="numeric"
        autoComplete="off"
        value={value}
        readOnly={!canEdit}
        onChange={(e) => {
          set(e.target.value);
          if (error) setError(null);
        }}
        aria-describedby={`${ids.help}${error && (error.field === which || error.field === null) ? ` ${ids.error}` : ''}`}
        aria-invalid={error?.field === which ? true : undefined}
        className={`${fieldClass} w-28 tabular-nums`}
        data-testid={`originals-${which}`}
      />
    </div>
  );

  return (
    <div data-testid="originals-retention" aria-labelledby="originals-retention-title" role="group">
      {title}
      <p className="text-fg-muted text-sm mb-4">{t('mediaDelivery.originalsIntro')}</p>
      <form onSubmit={save} noValidate className="flex flex-wrap items-end gap-3" data-testid="originals-retention-form">
        {field('retentionDays', 'mediaDelivery.originalsRetentionLabel', retentionText, setRetentionText)}
        {field('maxDays', 'mediaDelivery.originalsMaxLabel', maxText, setMaxText)}
        {canEdit && (
          <button type="submit" className={primaryButtonClass} disabled={saving} aria-busy={saving || undefined} data-testid="originals-retention-save">
            {saving ? t('mediaDelivery.limitSaving') : t('mediaDelivery.limitSave')}
          </button>
        )}
      </form>
      {error && (
        <p id={ids.error} role="alert" className="mt-2 text-sm text-danger-fg" data-testid="originals-retention-error" data-field={error.field ?? ''}>{error.text}</p>
      )}
      <p id={ids.help} className="mt-3 text-sm text-fg-muted" data-testid="originals-retention-help">
        {`${t('mediaDelivery.originalsHelp', { ...bounds, defaultRetention: n(ORIGINALS_RETENTION_DEFAULTS.retentionDays), defaultMax: n(ORIGINALS_RETENTION_DEFAULTS.maxDays) })} `}
        <span data-testid="originals-retention-updated">
          {view.isDefault || !updated || Number.isNaN(updated.getTime())
            ? t('mediaDelivery.limitDefault')
            : fillNodes(t('mediaDelivery.limitUpdated'), { time: <LocalTime value={updated} withTime /> })}
        </span>
        {!canEdit && <> <span data-testid="originals-retention-readonly">{t('mediaDelivery.originalsReadOnly')}</span></>}
      </p>
    </div>
  );
}
