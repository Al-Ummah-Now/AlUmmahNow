'use client';

import { useId, useState } from 'react';
import { LONG_VIDEOS_DEFAULTS, LONG_VIDEOS_RANGE, numberFormat, type LongVideos, type LongVideosView } from '@al-ummah/shared-types';
import { setLongVideos } from '@/lib/api/admin';
import { useLanguage } from '@/i18n/I18nProvider';
import { ErrorAlert, fieldClass } from '@/components/ui';
import { NumberField } from '@/components/forms/NumberField';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { reportError } from '@/lib/errors/reporter';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { SettingsForm, useSettingsRefresh } from '@/components/settings';
import { checkLongVideosInput } from './limit-form';

/**
 * Cloudflare R2 settings → Long videos on several machines (apps/media split.ts): the switch and the most
 * machines one video may have. Admins; audited, Undo in the toast. A change applies within a minute.
 */
export function LongVideosForm({ initial }: { initial: LongVideosView | null }) {
  const { t, locale } = useLanguage();
  const refresh = useSettingsRefresh();
  const { run } = useUndoableAction();
  const [view, setView] = useState<LongVideosView | null>(initial);
  const digits = (n: number) => numberFormat(locale, { useGrouping: false }).format(n);
  const [enabled, setEnabled] = useState(initial?.enabled ?? LONG_VIDEOS_DEFAULTS.enabled);
  const [machines, setMachines] = useState(initial ? digits(initial.maxMachines) : '');
  const [error, setError] = useState<{ text: string; field: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const ids = { enabled: useId(), machines: useId(), help: useId(), error: useId() };
  const bounds = { min: digits(LONG_VIDEOS_RANGE.min), max: digits(LONG_VIDEOS_RANGE.max) };

  const title = <h3 id="long-videos-title" className="text-base font-semibold text-fg mb-1 mt-6">{t('mediaDelivery.longVideosTitle')}</h3>;
  if (!view) {
    return (
      <div data-testid="long-videos">
        {title}
        <ErrorAlert testId="long-videos-unavailable">{t('mediaDelivery.limitUnavailable')}</ErrorAlert>
      </div>
    );
  }

  const updated = view.updatedAt ? new Date(view.updatedAt) : null;
  const said = (v: LongVideos) => (v.enabled ? t('mediaDelivery.longVideosOn', { max: digits(v.maxMachines) }) : t('mediaDelivery.longVideosOff'));

  const apply = async (next: LongVideos, undo: boolean): Promise<LongVideosView> => {
    const result = await setLongVideos(next, undo);
    if (!result.ok || !result.data) throw new Error(result.ok ? 'empty answer' : `HTTP ${result.status}: ${result.error}`);
    setView(result.data);
    setEnabled(result.data.enabled);
    setMachines(digits(result.data.maxMachines));
    refresh();
    return result.data;
  };

  const checked = checkLongVideosInput(enabled, machines, view);
  const save = async (): Promise<boolean> => {
    if (!checked.ok) {
      setError({ text: checked.error === 'unchanged' ? t('mediaDelivery.limitUnchanged') : t('mediaDelivery.longVideosErrorRange', bounds), field: checked.error !== 'unchanged' });
      return false;
    }
    setError(null);
    setSaving(true);
    const before = { enabled: view.enabled, maxMachines: view.maxMachines };
    try {
      await run({ action: () => apply(checked.value, false), undo: () => apply(before, true), message: said, undoneMessage: said(before) });
      return true;
    } catch (err) {
      reportError(err, { shown: true, extra: { what: 'long-videos' } });
      setError({ text: t('mediaDelivery.limitErrorSave'), field: false });
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="long-videos" aria-labelledby="long-videos-title" role="group">
      {title}
      <p className="text-fg-muted text-sm mb-4">{t('mediaDelivery.longVideosIntro')}</p>
      <SettingsForm id="media-long-videos" dirty={checked.ok || checked.error !== 'unchanged'} busy={saving} onSave={save} className="space-y-3" testId="long-videos-form">
        <label data-setting="r2-settings.longVideos" htmlFor={ids.enabled} className="flex items-center gap-2 text-sm font-medium text-fg">
          <input
            id={ids.enabled}
            type="checkbox"
            className="h-4 w-4 accent-primary"
            checked={enabled}
            onChange={(e) => {
              setEnabled(e.target.checked);
              setError(null);
            }}
            data-testid="long-videos-enabled"
          />
          {t('mediaDelivery.longVideosEnabled')}
        </label>
        <div data-setting="r2-settings.machines">
          <label htmlFor={ids.machines} className="block text-sm font-medium text-fg mb-1">{t('mediaDelivery.longVideosMachines')}</label>
          <NumberField
            id={ids.machines}
            autoComplete="off"
            value={machines}
            onChange={(e) => {
              setMachines(e.target.value);
              setError(null);
            }}
            aria-describedby={`${ids.help}${error ? ` ${ids.error}` : ''}`}
            aria-invalid={error?.field ? true : undefined}
            className={`${fieldClass} w-28 tabular-nums`}
            data-testid="long-videos-machines"
          />
        </div>
      </SettingsForm>
      {error && <p id={ids.error} role="alert" className="mt-2 text-sm text-danger-fg" data-testid="long-videos-error">{error.text}</p>}
      <p id={ids.help} className="mt-3 text-sm text-fg-muted" data-testid="long-videos-help">
        {`${t('mediaDelivery.longVideosHelp', bounds)} `}
        <span data-testid="long-videos-updated">
          {view.isDefault || !updated || Number.isNaN(updated.getTime())
            ? t('mediaDelivery.limitDefault')
            : fillNodes(t('mediaDelivery.limitUpdated'), { time: <LocalTime value={updated} withTime /> })}
        </span>
      </p>
    </div>
  );
}
