'use client';

import { useId, useState } from 'react';
import { ALERT_RECIPIENT_KINDS, joinMeta, validateAlertRecipients, type AlertRecipientKind, type AlertRecipients } from '@al-ummah/shared-types';
import type { ActionResult } from '@/lib/api/errors';
import type { AlertRecipientsView } from '@/lib/api/admin';
import type { MessageKey } from '@/i18n/translate';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { ErrorAlert, cardClass, fieldClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { UserName } from '@/components/audit/UserName';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { RelatedSettings, SETTING_SECTION_CLASS, SettingsForm, useSettingsRefresh, settingAnchorId, useDraft } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { SettingLabel } from '@/components/help/HelpTip';

interface HistoryEntry {
  id: string;
  oldValue: string | null;
  newValue: string;
  actorId: string;
  createdAt: string;
}

/** Kinds whose mail reaches admin accounts only (Admin notifications): other addresses are marked. */
const STAFF_ONLY: readonly AlertRecipientKind[] = ['errors', 'cost'];

const toText = (list: string[]) => list.join('\n');
const fromText = (text: string) => text.split(/[\n,،;]+/).map((s) => s.trim()).filter(Boolean);

/**
 * Alert recipients (#1433): who gets error, status, cost and contact mail. One list per kind, one
 * address per line. Admins and super admins read (the page hides it from moderators); super admins
 * change it (audited in admin-api).
 */
export function AlertRecipientsSetting({
  view,
  history,
  save: saveRecipients,
}: {
  view: AlertRecipientsView;
  history: HistoryEntry[];
  save: (recipients: AlertRecipients) => Promise<ActionResult<AlertRecipientsView>>;
}) {
  const { t, locale } = useLanguage();
  const refresh = useSettingsRefresh();
  const ids = useId();
  const [text, setText] = useDraft<Record<AlertRecipientKind, string>>('alert-recipients', 'text', () => Object.fromEntries(ALERT_RECIPIENT_KINDS.map((k) => [k, toText(view.recipients[k])])) as Record<AlertRecipientKind, string>);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The last save could not update the status Worker's copy: saving the same list again retries it
  const [statusCopyFailed, setStatusCopyFailed] = useState(false);
  const n = (value: number) => formatNumber(value, locale);
  const staff = new Set(view.staffAddresses);

  const draft = Object.fromEntries(ALERT_RECIPIENT_KINDS.map((k) => [k, fromText(text[k])])) as AlertRecipients;
  const validation = validateAlertRecipients(draft);
  const unchanged = validation.ok && ALERT_RECIPIENT_KINDS.every((k) => toText(validation.value[k]) === toText(view.recipients[k]));

  const problemText = (): string | null => {
    if (validation.ok) return null;
    const e = validation.error;
    if (e.problem === 'invalid_address') return t('alertRecipients.invalidAddress', { kind: t(`alertRecipients.kinds.${e.kind}.title` as MessageKey), address: e.address });
    if (e.problem === 'count') return t('alertRecipients.countError', { kind: t(`alertRecipients.kinds.${e.kind}.title` as MessageKey), min: n(e.min), max: n(e.max) });
    return t('alertRecipients.saveFailed');
  };

  const summary = (raw: string | null) => {
    try {
      const v = raw ? (JSON.parse(raw) as Partial<AlertRecipients>) : null;
      if (!v) return '—';
      return joinMeta(locale, ALERT_RECIPIENT_KINDS.map((k) => `${t(`alertRecipients.kinds.${k}.title` as MessageKey)}: ${(v[k] ?? []).length ? (v[k] ?? []).join(', ') : '—'}`), '·');
    } catch {
      return '—';
    }
  };

  async function save(): Promise<boolean> {
    const problem = problemText();
    if (problem || !validation.ok) {
      setError(problem);
      return false;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveRecipients(validation.value);
      if (!result.ok) {
        logger.warn('[platform-settings] Alert recipients save failed', { status: result.status });
        setError(result.status === 401 ? t('errors.notAuthenticated') : t('alertRecipients.saveFailed'));
        return false;
      }
      // Show the list as saved (lower case, one per line, no repeats)
      setText(Object.fromEntries(ALERT_RECIPIENT_KINDS.map((k) => [k, toText(result.data.recipients[k])])) as Record<AlertRecipientKind, string>);
      const copyFailed = result.data.statusMirrored === false;
      setStatusCopyFailed(copyFailed);
      setNotice(copyFailed ? t('alertRecipients.statusCopyFailed') : t('alertRecipients.saved'));
      refresh();
      return true;
    } catch (e) {
      logger.error('[platform-settings] Alert recipients save request failed', { error: e instanceof Error ? e.message : String(e) });
      setError(t('alertRecipients.saveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <HelpCard help="platform-settings.recipient-lists" id={settingAnchorId('platform-alert-recipients')} className={`${cardClass} ${SETTING_SECTION_CLASS} mb-6`} aria-labelledby={`${ids}-title`} data-testid="alert-recipients-setting">
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">
        {t('alertRecipients.title')}
      </h2>
      <p className="text-sm text-fg-muted mb-4">{t('alertRecipients.subtitle')}</p>

      <SettingsForm id="alert-recipients" dirty={!unchanged} busy={busy} canSave={view.canEdit} onSave={save}>
        <fieldset disabled={!view.canEdit || busy} className="grid gap-4 md:grid-cols-2">
          {ALERT_RECIPIENT_KINDS.map((kind) => {
            const { min, max } = view.limits[kind];
            const listed = [...new Set(fromText(text[kind]).map((a) => a.toLowerCase()))];
            const outside = STAFF_ONLY.includes(kind) ? listed.filter((a) => view.recipients[kind].includes(a) && !staff.has(a)) : [];
            const invalid = Boolean(error && !validation.ok && validation.error.kind === kind);
            const defaults = view.defaults[kind];
            const title = t(`alertRecipients.kinds.${kind}.title` as MessageKey);
            return (
              <div data-setting={`alert-recipients.${kind}`} key={kind} className="flex min-w-0 flex-col gap-1 text-sm text-fg-muted">
                <SettingLabel htmlFor={`${ids}-${kind}`} helpId="platform.alertRecipients.lists" context={title}>{title}</SettingLabel>
                <span id={`${ids}-${kind}-what`} className="text-xs">{t(`alertRecipients.kinds.${kind}.help` as MessageKey)}</span>
                <textarea
                  id={`${ids}-${kind}`}
                  data-help="platform.alertRecipients.lists"
                  rows={3}
                  value={text[kind]}
                  onChange={(e) => {
                    setText((s) => ({ ...s, [kind]: e.target.value }));
                    setError(null);
                    setNotice(null);
                  }}
                  aria-describedby={`${ids}-${kind}-what ${ids}-${kind}-range${outside.length > 0 ? ` ${ids}-${kind}-not-staff` : ''}`}
                  aria-invalid={invalid || undefined}
                  className={`${fieldClass} min-w-0 font-mono rtl:text-right`}
                  dir="ltr"
                  spellCheck={false}
                  autoComplete="off"
                  data-testid={`alert-recipients-${kind}`}
                />
                <span id={`${ids}-${kind}-range`} className="text-xs">
                  {t('alertRecipients.range', { min: n(min), max: n(max), defaults: defaults.length ? defaults.join(', ') : t('alertRecipients.none') })}
                </span>
                {outside.length > 0 && (
                  <span id={`${ids}-${kind}-not-staff`} className="text-xs text-warning-fg" data-testid={`alert-recipients-${kind}-not-staff`}>
                    {t('alertRecipients.notStaff', { addresses: outside.join(', ') })}
                  </span>
                )}
              </div>
            );
          })}
        </fieldset>

        <p className="text-sm text-fg-muted" data-testid="alert-recipients-last-changed">
          {view.updatedAt
            ? fillNodes(t('platformSettings.lastChanged'), {
                date: <LocalTime value={view.updatedAt} withTime />,
                actor: view.updatedBy ? <UserName id={view.updatedBy} showEmail={false} /> : '—',
              })
            : t('platformSettings.neverChanged')}
        </p>

        {!view.canEdit && <p className="text-sm text-fg-muted" data-testid="alert-recipients-read-only">{t('alertRecipients.readOnly')}</p>}
        {error && <ErrorAlert testId="alert-recipients-save-error">{error}</ErrorAlert>}
        <p role="status" className="text-sm text-fg" data-testid="alert-recipients-saved">{notice}</p>
        {view.canEdit && unchanged && statusCopyFailed && (
          <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => void save()} data-testid="alert-recipients-status-copy-retry">
            {t('alertRecipients.retryStatusCopy')}
          </button>
        )}
      </SettingsForm>

      <h3 className="text-sm font-semibold text-fg mt-6 mb-2">{t('platformSettings.historyTitle')}</h3>
      {history.length === 0 ? (
        <p className="text-sm text-fg-muted">{t('platformSettings.historyEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm text-fg-muted break-words" data-testid="alert-recipients-history">
          {history.map((h) => (
            <li key={h.id}>
              {fillNodes(t('platformSettings.historyEntry', { from: summary(h.oldValue), to: summary(h.newValue) }), {
                date: <LocalTime value={h.createdAt} withTime />,
                actor: <UserName id={h.actorId} showEmail={false} />,
              })}
            </li>
          ))}
        </ul>
      )}
      <RelatedSettings settingId="platform-alert-recipients" />
    </HelpCard>
  );
}
