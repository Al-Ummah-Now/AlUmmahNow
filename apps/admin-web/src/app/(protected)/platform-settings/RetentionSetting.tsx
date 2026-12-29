'use client';

import { useEffect, useId, useRef, useState, type ComponentProps } from 'react';
import { localizeDigits, parseDigits, type RetentionSettings, type RetentionView } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatDate, formatNumber } from '@/i18n/translate';
import { ConfirmDialog } from '@/components/content/actions';
import { ErrorAlert, cardClass, fieldClass, fieldInvalidClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, SettingsForm, useSettingsRefresh, settingAnchorId, useDraft } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { SettingLabel } from '@/components/help/HelpTip';
import { RetentionPurges } from './RetentionPurges';
import { checkRetentionInput, parseHistoryValue, retentionFieldProblems, retentionShortenings, type Shortening } from './retention-form';

interface HistoryEntry {
  id: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  createdAt: string;
}

/**
 * Retention (#1432): how long soft-deleted items stay restorable (every admin delete, the admin
 * "Recently deleted" items, scholar sites, status incidents and webhooks, creators' deleted videos;
 * not revoked invites, fixed at 30 days) and how long the Errors page keeps its data. Every admin
 * reads it; super admins change it. Shortening asks first: what was deleted before keeps the window
 * it was deleted under, new deletions get the new one (shared-types retention.ts).
 */
export function RetentionSetting({
  view,
  history,
  save: saveSettings,
  purges,
}: {
  view: RetentionView;
  history: HistoryEntry[];
  save: (input: { softDeleteDays: number; errorDays: number }) => Promise<ActionResult<RetentionView>>;
  /** Purge now and the latest run of each purge (RetentionPurges.tsx); left out when they could not be read. */
  purges?: ComponentProps<typeof RetentionPurges>;
}) {
  const { t, locale } = useLanguage();
  const refresh = useSettingsRefresh();
  const ids = useId();
  const canEdit = view.canEdit === true;
  const [restoreText, setRestoreText] = useDraft('retention', 'restore', localizeDigits(locale, view.softDeleteDays));
  const [errorText, setErrorText] = useDraft('retention', 'errors', localizeDigits(locale, view.errorDays));
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Shortening[] | null>(null);
  // The save landed but the status page's copy did not: the values saved, sent again by Retry. Kept here, not
  // read from `view`, which still holds the old values until the refresh lands (a retry would revert the save)
  const [statusCopyRetry, setStatusCopyRetry] = useState<RetentionSettings | null>(null);

  // A saved value (refresh) or a language switch: the fields show it in the page's digits
  // (not on the first run: the tab may have opened with edits kept from before)
  const shown = useRef(`${view.softDeleteDays},${view.errorDays}`);
  useEffect(() => {
    const now = `${view.softDeleteDays},${view.errorDays}`;
    if (shown.current === now) return;
    shown.current = now;
    setRestoreText(localizeDigits(locale, view.softDeleteDays));
    setErrorText(localizeDigits(locale, view.errorDays));
  }, [view.softDeleteDays, view.errorDays]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setRestoreText((text) => localizeDigits(locale, parseDigits(text)));
    setErrorText((text) => localizeDigits(locale, parseDigits(text)));
  }, [locale]);

  const n = (value: number) => formatNumber(value, locale);
  const check = checkRetentionInput(restoreText, errorText, view.range);
  const invalid = retentionFieldProblems(restoreText, errorText, view.range);
  const unchanged = check.ok && check.value.softDeleteDays === view.softDeleteDays && check.value.errorDays === view.errorDays;
  // Only fields changed below their configured value ask first
  const shortening = check.ok ? retentionShortenings(check.value, view) : [];
  const rangeError = t('platformSettings.retentionRangeError', { min: n(view.range.min), max: n(view.range.max) });
  const showInvalid = (field: 'softDeleteDays' | 'errorDays') => attempted && invalid[field];

  const formatEntry = (raw: string | null) => {
    const v = parseHistoryValue(raw);
    return v ? t('platformSettings.retentionSummary', { restore: v.softDeleteDays, errors: v.errorDays }) : raw ?? '—';
  };
  const clear = () => {
    setError(null);
    setNotice(null);
  };

  /** null: shortening asks first, and saves from its dialog */
  async function submit(): Promise<boolean | null> {
    setAttempted(true);
    if (!check.ok) {
      setError(rangeError);
      // The first wrong field gets the focus, its error read with it
      document.getElementById(`${ids}-${check.field === 'softDeleteDays' ? 'restore' : 'errors'}`)?.focus();
      return false;
    }
    if (shortening.length) {
      setConfirming(shortening);
      return null;
    }
    return save(check.value);
  }

  async function save(value: { softDeleteDays: number; errorDays: number }): Promise<boolean> {
    setBusy(true);
    clear();
    try {
      const result = await saveSettings(value);
      if (!result.ok) {
        logger.warn('[platform-settings] Retention save failed', { status: result.status });
        setError(
          result.status === 401 ? t('errors.notAuthenticated') : result.status === 503 ? t('platformSettings.retentionUnavailable') : t('platformSettings.retentionSaveFailed'),
        );
        return false;
      }
      setAttempted(false);
      const statusMirrored = (result.data as { statusMirrored?: boolean } | undefined)?.statusMirrored;
      setStatusCopyRetry(statusMirrored === false ? { softDeleteDays: value.softDeleteDays, errorDays: value.errorDays } : null);
      setNotice(statusMirrored === false ? t('platformSettings.retentionStatusCopyFailed') : t('platformSettings.retentionSaved'));
      refresh();
      return true;
    } catch (e) {
      logger.error('[platform-settings] Retention save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('platformSettings.retentionSaveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  // Items deleted before a shortening keep the window they were deleted under (shared-types retention.ts)
  const keptLines = view.softDeleteKept.map((kept) => (
    <p key={kept.deletedBefore} className="text-sm text-fg" data-testid="retention-transition-restore">
      {fillNodes(t('platformSettings.retentionTransitionRestore', { days: kept.days }), {
        changed: <LocalTime value={kept.deletedBefore} withTime />,
        date: <LocalTime value={kept.until} withTime />,
      })}
    </p>
  ));
  const errorTransition = view.errorOldWindow ? (
    <p className="text-sm text-fg" data-testid="retention-transition-errors">
      {fillNodes(t('platformSettings.retentionTransitionErrors', { days: view.errorOldWindow.days }), { date: <LocalTime value={view.errorOldWindow.until} withTime /> })}
    </p>
  ) : null;

  const describedBy = (field: 'restore' | 'errors', key: 'softDeleteDays' | 'errorDays') =>
    [`${ids}-${field}-help`, showInvalid(key) ? `${ids}-${field}-error` : ''].filter(Boolean).join(' ');

  return (
    <HelpCard help="platform-settings.retention"
      id={settingAnchorId('platform-retention')}
      className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`}
      aria-labelledby={`${ids}-title`}
      data-testid="retention-setting"
      data-restore-days={view.softDeleteDays}
      data-error-days={view.errorDays}
      data-error-days-in-force={view.effectiveErrorDays}
    >
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">
        {t('platformSettings.retentionTitle')}
      </h2>
      <p className="text-sm text-fg-muted mb-4">{t('platformSettings.retentionSubtitle')}</p>

      <SettingsForm id="retention" dirty={!unchanged} busy={busy} canSave={canEdit} onSave={submit}>
        <fieldset disabled={!canEdit || busy} className="grid gap-4 sm:grid-cols-2">
          <div data-setting="retention.restore" className="flex flex-col gap-1 text-sm text-fg-muted">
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
              aria-describedby={describedBy('restore', 'softDeleteDays')}
              aria-invalid={showInvalid('softDeleteDays') || undefined}
              className={`${fieldClass} rtl:text-right${showInvalid('softDeleteDays') ? ` ${fieldInvalidClass}` : ''}`}
              dir="ltr"
              data-testid="retention-restore-days"
            />
            <span id={`${ids}-restore-help`} className="text-xs">
              {t('platformSettings.retentionRestoreHint', { min: n(view.range.min), max: n(view.range.max), defaultValue: n(view.defaults.softDeleteDays) })}
            </span>
            {showInvalid('softDeleteDays') && (
              <span id={`${ids}-restore-error`} className="text-xs text-danger-fg" data-testid="retention-restore-error">
                {rangeError}
              </span>
            )}
          </div>
          <div data-setting="retention.errors" className="flex flex-col gap-1 text-sm text-fg-muted">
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
              aria-describedby={describedBy('errors', 'errorDays')}
              aria-invalid={showInvalid('errorDays') || undefined}
              className={`${fieldClass} rtl:text-right${showInvalid('errorDays') ? ` ${fieldInvalidClass}` : ''}`}
              dir="ltr"
              data-testid="retention-errors-days"
            />
            <span id={`${ids}-errors-help`} className="text-xs">
              {t('platformSettings.retentionErrorsHint', { min: n(view.range.min), max: n(view.range.max), defaultValue: n(view.defaults.errorDays) })}
            </span>
            {showInvalid('errorDays') && (
              <span id={`${ids}-errors-error`} className="text-xs text-danger-fg" data-testid="retention-errors-error">
                {rangeError}
              </span>
            )}
          </div>
        </fieldset>

        {keptLines}
        {errorTransition}
        {canEdit && shortening.length > 0 && (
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

        {!canEdit && (
          <p className="text-sm text-fg-muted" data-testid="retention-read-only">
            {t('platformSettings.retentionReadOnly')}
          </p>
        )}
        {error && <ErrorAlert testId="retention-save-error">{error}</ErrorAlert>}
        <p role="status" className="text-sm text-fg" data-testid="retention-saved">
          {notice}
        </p>
        {canEdit && statusCopyRetry && (
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={busy}
            onClick={() => void save(statusCopyRetry)}
            data-testid="retention-status-copy-retry"
          >
            {t('platformSettings.retentionStatusCopyRetry')}
          </button>
        )}
      </SettingsForm>

      <h3 className="text-sm font-semibold text-fg mt-6 mb-2">{t('platformSettings.historyTitle')}</h3>
      {history.length === 0 ? (
        <p className="text-sm text-fg-muted">{t('platformSettings.historyEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm text-fg-muted" data-testid="retention-history">
          {history.map((h) => {
            const failed = parseHistoryValue(h.newValue)?.failed === true;
            return (
              <li key={h.id} className={failed ? 'text-danger-fg' : undefined} data-failed={failed ? 'true' : undefined}>
                {fillNodes(t(failed ? 'platformSettings.retentionHistoryFailed' : 'platformSettings.historyEntry', { from: formatEntry(h.oldValue), to: formatEntry(h.newValue) }), {
                  date: <LocalTime value={h.createdAt} withTime />,
                  actor: <UserName id={h.actorId} showEmail={false} />,
                })}
              </li>
            );
          })}
        </ul>
      )}
      {confirming && check.ok && (
        <ConfirmDialog
          open
          title={t('platformSettings.retentionConfirmTitle')}
          body={t(
            confirming.every((c) => c.field === 'errorDays')
              ? 'platformSettings.retentionConfirmBodyErrors'
              : confirming.some((c) => c.field === 'errorDays')
                ? 'platformSettings.retentionConfirmBodyBoth'
                : 'platformSettings.retentionConfirmBody',
            { date: formatDate(confirming.map((c) => c.until).sort().at(-1) as string, locale, true) },
          )}
          bullets={confirming.map((c) =>
            t(c.field === 'softDeleteDays' ? 'platformSettings.retentionConfirmRestore' : 'platformSettings.retentionConfirmErrors', {
              from: c.from,
              to: c.to,
              date: formatDate(c.until, locale, true),
            }),
          )}
          confirmLabel={t('platformSettings.retentionConfirmAction')}
          testId="retention-shorten"
          // Shortening deletes sooner: the confirming action is the danger one, Cancel stays secondary
          danger
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const value = check.value;
            setConfirming(null);
            void save(value);
          }}
        />
      )}
      {purges && <RetentionPurges {...purges} />}
      <RelatedSettings settingId="platform-retention" />
    </HelpCard>
  );
}
