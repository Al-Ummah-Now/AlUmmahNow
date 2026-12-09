'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { localizeDigits, type RetentionView } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass, primaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { SettingLabel } from '@/components/help/HelpTip';
import { checkRetentionInput } from './retention-form';

interface HistoryEntry {
  id: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  createdAt: string;
}

function parseHistoryValue(raw: string | null): { softDeleteDays: number; errorDays: number } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { softDeleteDays?: unknown; errorDays?: unknown };
    return typeof v.softDeleteDays === 'number' && typeof v.errorDays === 'number' ? { softDeleteDays: v.softDeleteDays, errorDays: v.errorDays } : null;
  } catch {
    return null;
  }
}

/**
 * Retention (#1432): how long soft-deleted items stay restorable (every admin delete, the admin
 * "Recently deleted" items, scholar sites, status incidents and webhooks, creators' deleted videos)
 * and how long the Errors page keeps its data. Every admin reads it; super admins change it.
 */
export function RetentionSetting({
  view,
  history,
  save: saveSettings,
}: {
  view: RetentionView;
  history: HistoryEntry[];
  save: (input: { softDeleteDays: number; errorDays: number }) => Promise<ActionResult<RetentionView>>;
}) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const ids = useId();
  const canEdit = view.canEdit === true;
  const [restoreText, setRestoreText] = useState(localizeDigits(locale, view.softDeleteDays));
  const [errorText, setErrorText] = useState(localizeDigits(locale, view.errorDays));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const n = (value: number) => formatNumber(value, locale);
  const check = checkRetentionInput(restoreText, errorText, view.range);
  const unchanged = check.ok && check.value.softDeleteDays === view.softDeleteDays && check.value.errorDays === view.errorDays;
  const shorter = check.ok && check.value.softDeleteDays < view.softDeleteDays;

  const formatEntry = (raw: string | null) => {
    const v = parseHistoryValue(raw);
    return v ? t('platformSettings.retentionSummary', { restore: v.softDeleteDays, errors: v.errorDays }) : raw ?? '—';
  };
  const clear = () => {
    setError(null);
    setNotice(null);
  };

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canEdit) return;
    if (!check.ok) {
      setError(t('platformSettings.retentionRangeError', { min: n(view.range.min), max: n(view.range.max) }));
      return;
    }
    if (unchanged) return;
    setBusy(true);
    clear();
    try {
      const result = await saveSettings(check.value);
      if (!result.ok) {
        logger.warn('[platform-settings] Retention save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('platformSettings.retentionSaveFailed'));
        return;
      }
      setNotice(t('platformSettings.retentionSaved'));
      router.refresh();
    } catch (e) {
      logger.error('[platform-settings] Retention save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('platformSettings.retentionSaveFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      id={settingAnchorId('platform-retention')}
      className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`}
      aria-labelledby={`${ids}-title`}
      data-testid="retention-setting"
      data-restore-days={view.softDeleteDays}
      data-error-days={view.errorDays}
    >
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">
        {t('platformSettings.retentionTitle')}
      </h2>
      <p className="text-sm text-fg-muted mb-4">{t('platformSettings.retentionSubtitle')}</p>

      <form onSubmit={save} className="space-y-4" noValidate>
        <fieldset disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1 text-sm text-fg-muted">
            <SettingLabel htmlFor={`${ids}-restore`} helpId="platform.retention.restoreDays">
              {t('platformSettings.retentionRestore')}
            </SettingLabel>
            <input
              id={`${ids}-restore`}
              data-help="platform.retention.restoreDays"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={restoreText}
              onChange={(e) => {
                setRestoreText(e.target.value);
                clear();
              }}
              aria-describedby={`${ids}-restore-help`}
              aria-invalid={!check.ok && check.field === 'softDeleteDays'}
              className={`${fieldClass} rtl:text-right`}
              dir="ltr"
              data-testid="retention-restore-days"
            />
            <span id={`${ids}-restore-help`} className="text-xs">
              {t('platformSettings.retentionRestoreHint', { min: n(view.range.min), max: n(view.range.max), defaultValue: n(view.defaults.softDeleteDays) })}
            </span>
          </div>
          <div className="flex flex-col gap-1 text-sm text-fg-muted">
            <SettingLabel htmlFor={`${ids}-errors`} helpId="platform.retention.errorDays">
              {t('platformSettings.retentionErrors')}
            </SettingLabel>
            <input
              id={`${ids}-errors`}
              data-help="platform.retention.errorDays"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={errorText}
              onChange={(e) => {
                setErrorText(e.target.value);
                clear();
              }}
              aria-describedby={`${ids}-errors-help`}
              aria-invalid={!check.ok && check.field === 'errorDays'}
              className={`${fieldClass} rtl:text-right`}
              dir="ltr"
              data-testid="retention-errors-days"
            />
            <span id={`${ids}-errors-help`} className="text-xs">
              {t('platformSettings.retentionErrorsHint', { min: n(view.range.min), max: n(view.range.max), defaultValue: n(view.defaults.errorDays) })}
            </span>
          </div>
        </fieldset>

        {canEdit && shorter && (
          <p className="text-sm text-fg" data-testid="retention-shorter-note">
            {t('platformSettings.retentionShorterNote')}
          </p>
        )}

        <p className="text-sm text-fg-muted" data-testid="retention-last-changed">
          {view.updatedAt
            ? fillNodes(t('platformSettings.lastChanged'), {
                date: <LocalTime value={view.updatedAt} withTime />,
                actor: view.updatedBy ? <UserName id={view.updatedBy} showEmail={false} /> : '—',
              })
            : t('platformSettings.neverChanged')}
        </p>

        {canEdit ? (
          <button type="submit" className={primaryButtonClass} disabled={busy || unchanged} data-testid="retention-save">
            {busy ? t('platformSettings.saving') : t('platformSettings.save')}
          </button>
        ) : (
          <p className="text-sm text-fg-muted" data-testid="retention-read-only">
            {t('platformSettings.retentionReadOnly')}
          </p>
        )}
        {error && <ErrorAlert testId="retention-save-error">{error}</ErrorAlert>}
        <p role="status" className="text-sm text-fg" data-testid="retention-saved">
          {notice}
        </p>
      </form>

      <h3 className="text-sm font-semibold text-fg mt-6 mb-2">{t('platformSettings.historyTitle')}</h3>
      {history.length === 0 ? (
        <p className="text-sm text-fg-muted">{t('platformSettings.historyEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm text-fg-muted" data-testid="retention-history">
          {history.map((h) => (
            <li key={h.id}>
              {fillNodes(t('platformSettings.historyEntry', { from: formatEntry(h.oldValue), to: formatEntry(h.newValue) }), {
                date: <LocalTime value={h.createdAt} withTime />,
                actor: <UserName id={h.actorId} showEmail={false} />,
              })}
            </li>
          ))}
        </ul>
      )}
      <RelatedSettings settingId="platform-retention" />
    </section>
  );
}
