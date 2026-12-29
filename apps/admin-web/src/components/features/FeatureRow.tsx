'use client';

/**
 * One feature on the Features page: a compact row (name, one line, "Open settings", Details, the switch
 * with its state in words). What needs someone now (setup, a switch it waits for, an approval, a lock,
 * the answer to a press) is always in view; the full help, who changed it last, the history and the
 * related settings are in the row's Details.
 */
import { featureDefinition, formatCompact, formatList, type FeatureKey, type FeatureText } from '@al-ummah/shared-types';
import type { FeatureItem } from '@/lib/api/features';
import { featureNotes, featureSettings, lockReason, preconditionText, settingForHref, switchWords, type FeatureNote, type FeatureRow } from '@/lib/features/page-model';
import { canAccessSetting, featureSettingId } from '@/lib/settings-relations';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import AppLink from '@/components/AppLink';
import { LocalTime } from '@/components/LocalTime';
import { Icon } from '@/components/shell/icons';
import { useNavAccess } from '@/components/shell/nav-access';
import { linkClass } from '@/components/ui';
import { RelatedSettings, settingHref } from '@/components/settings';
import { FeatureSwitch } from './FeatureSwitch';

export type RowMessage = { kind: 'conflict' } | { kind: 'pending'; requestId: string; enabled: boolean } | { kind: 'precondition'; reason: FeatureText | null } | { kind: 'error'; message: string };

/** A 44 px target on phones, a line of text from 640 px */
const actionClass = `${linkClass} inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap text-sm font-medium sm:min-h-9`;

export function FeatureRowView({
  row,
  locale,
  canManage,
  busy,
  message,
  targeted,
  open,
  onOpenChange,
  onToggle,
  onHistory,
  onGoTo,
}: {
  row: FeatureRow;
  locale: Locale;
  canManage: boolean;
  busy: boolean;
  message: RowMessage | null;
  targeted: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (next: boolean) => void;
  onHistory: () => void;
  /** To another feature's row (the one this waits for) */
  onGoTo: (key: FeatureKey) => void;
}) {
  const { t } = useLanguage();
  const access = useNavAccess();
  const { item, def } = row;
  const name = def.name[locale];
  const nameId = `feature-${item.key}-name`;
  const lineId = `feature-${item.key}-line`;
  const detailsId = `feature-${item.key}-details`;
  const words = switchWords(item);
  const lock = lockReason(item, canManage);
  const notes = featureNotes(item, locale);
  const settings = featureSettings(item);
  const settingId = featureSettingId(item.key);
  return (
    <li
      id={item.key}
      data-setting-row=""
      className={`scroll-mt-40 px-4 py-3 focus:outline-none sm:px-5 ${targeted ? 'bg-chip-reviewing-bg' : ''}`}
      data-testid="feature-row"
      data-key={item.key}
      data-enabled={String(item.enabled)}
      data-effective={String(item.effective)}
      data-words={words}
      data-lock={lock ?? ''}
      data-open={String(open)}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-center">
        <div className="min-w-0 pt-2 sm:pt-0">
          <h3 id={nameId} className="text-base font-semibold text-fg [text-wrap:balance]">
            {name}
          </h3>
          <p id={lineId} className="text-sm text-fg-muted [text-wrap:pretty]" data-testid="feature-line">
            {def.line[locale]}
          </p>
        </div>
        <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-x-5 sm:col-span-1 sm:row-start-auto sm:justify-end">
          {settings && canAccessSetting(settings, access) && (
            <AppLink href={settingHref(settings)} className={actionClass} aria-label={t('features.openSettingsFor', { name })} data-testid="feature-settings-link">
              <Icon name="sliders" className="size-4 shrink-0" />
              {t('features.openSettings')}
            </AppLink>
          )}
          <button type="button" className={actionClass} aria-expanded={open} aria-controls={detailsId} aria-label={t('features.detailsFor', { name })} onClick={() => onOpenChange(!open)} data-testid="feature-details-button">
            {t('features.details')}
            <Icon name="chevron" className={`size-4 shrink-0 transition-transform motion-reduce:transition-none ${open ? '-rotate-90' : 'rotate-90'}`} />
          </button>
        </div>
        <div className="col-start-2 row-start-1 flex justify-end sm:col-start-3 sm:min-w-36">
          <FeatureSwitch
            data-setting-exempt="the row is the setting: the search finds it by the row's id"
            checked={item.enabled && !item.envOverride}
            words={words}
            labelledBy={nameId}
            describedBy={lineId}
            // A change already waits for approval: one at a time (the server refuses a second)
            locked={lock !== null || !!item.pending}
            busy={busy}
            onChange={onToggle}
            testId={`feature-switch-${item.key}`}
          />
        </div>
      </div>

      {(notes.length > 0 || lock === 'superAdminOnly') && (
        <ul className="mb-1 mt-2 space-y-1.5" data-testid="feature-notes">
          {notes.map((note) => (
            <NoteLine key={note.kind} note={note} locale={locale} onGoTo={onGoTo} />
          ))}
          {lock === 'superAdminOnly' && (
            <li className="flex items-start gap-2 text-sm text-fg-muted" data-note="superAdminOnly">
              <Icon name="lock" className="mt-0.5 size-4 shrink-0" />
              <span>{t('features.lock.superAdminOnly')}</span>
            </li>
          )}
        </ul>
      )}

      {item.pending && message?.kind !== 'pending' && (
        <p className="mb-1 mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" data-testid="feature-pending">
          <span className="inline-flex items-center gap-1 rounded bg-chip-pending-bg px-2 py-0.5 font-medium text-chip-pending-fg">
            <Icon name="clock" className="size-4" />
            {t(item.pending.enabled ? 'features.pending.chipOn' : 'features.pending.chipOff')}
          </span>
          <AppLink href={`/approvals/${encodeURIComponent(item.pending.requestId)}`} className={linkClass} data-testid="feature-pending-link">
            {t('features.pending.view')}
          </AppLink>
        </p>
      )}
      {message && <RowMessageView message={message} />}

      <div id={detailsId} hidden={!open} className="mb-1 mt-3 border-t border-border/70 pt-3" data-testid="feature-details">
        {/* The help says what people lose while it is off, so it says so beside a switch that is on */}
        <p className="text-sm font-medium text-fg-muted">{t('features.confirm.loses')}</p>
        <p className="mt-0.5 max-w-3xl text-sm text-fg [text-wrap:pretty]" data-testid="feature-help">
          {def.help[locale]}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-muted">
          <p data-testid="feature-status">
            <StatusLine item={item} />
          </p>
          <button type="button" onClick={onHistory} className={`${linkClass} inline-flex min-h-11 items-center gap-1 sm:min-h-0`} aria-label={t('features.historyFor', { name })} data-testid="feature-history-link">
            <Icon name="clock" className="size-4" />
            {t('features.history')}
          </button>
        </div>
        {settingId && <RelatedSettings settingId={settingId} compact />}
      </div>
    </li>
  );
}

function StatusLine({ item }: { item: FeatureItem }) {
  const { t } = useLanguage();
  const who = item.updatedBy?.name || t('features.someAdmin');
  if (!item.updatedAt || !item.updatedBy) return <>{t('features.neverChanged')}</>;
  const marker = '\u0000';
  const [before, after = ''] = t('features.changedBy', { name: marker, time: '\u0001' }).split('\u0001');
  const [lead, tail = ''] = before.split(marker);
  return (
    <>
      {lead}
      <bdi>{who}</bdi>
      {tail}
      <LocalTime value={item.updatedAt} testId="feature-changed-at" />
      {after}
    </>
  );
}

function NoteLine({ note, locale, onGoTo }: { note: FeatureNote; locale: Locale; onGoTo: (key: FeatureKey) => void }) {
  const { t } = useLanguage();
  const access = useNavAccess();
  switch (note.kind) {
    case 'blocked':
    case 'needsFirst': {
      const names = formatList(locale, note.by.map((k) => featureDefinition(k).name[locale]));
      return (
        <li className="flex items-start gap-2 text-sm text-fg" data-note={note.kind}>
          <Icon name="layers" className={`mt-0.5 size-4 shrink-0 ${note.kind === 'blocked' ? 'text-warning-fg' : 'text-fg-muted'}`} />
          <span>
            {t(note.kind === 'blocked' ? 'features.notes.blocked' : 'features.notes.needsFirst', { names })}{' '}
            {note.by.map((key) => (
              <a
                key={key}
                href={`#${key}`}
                className={`${linkClass} me-2 inline-block underline underline-offset-2`}
                onClick={(event) => {
                  event.preventDefault();
                  onGoTo(key);
                }}
                data-testid="feature-required-link"
                data-target={key}
              >
                {t('features.notes.goTo', { name: featureDefinition(key).name[locale] })}
              </a>
            ))}
          </span>
        </li>
      );
    }
    case 'needsSetup': {
      const setup = settingForHref(note.href);
      return (
        <li className="flex items-start gap-2 text-sm text-fg" data-note="needsSetup">
          <Icon name="alert" className="mt-0.5 size-4 shrink-0 text-warning-fg" />
          <span>
            {note.note ? t('features.notes.needsSetup', { note: note.note }) : t('features.notes.needsSetupPlain')}
            {setup && canAccessSetting(setup, access) && (
              <>
                {' '}
                <AppLink href={settingHref(setup)} className={`${linkClass} whitespace-nowrap underline underline-offset-2`} data-testid="feature-setup-link">
                  {t('features.notes.setUp')}
                </AppLink>
              </>
            )}
          </span>
        </li>
      );
    }
    case 'envOverride':
      return (
        <li className="flex items-start gap-2 text-sm text-fg" data-note="envOverride">
          <Icon name="lock" className="mt-0.5 size-4 shrink-0 text-fg-muted" />
          <span>{t('features.notes.envOverride')}</span>
        </li>
      );
    case 'parked':
      return (
        <li className="flex items-start gap-2 text-sm text-fg" data-note="parked">
          <Icon name="clock" className="mt-0.5 size-4 shrink-0 text-fg-muted" />
          <span>{t('features.notes.parked', { count: note.count >= 1000 ? formatCompact(locale, note.count) : formatNumber(note.count, locale) })}</span>
        </li>
      );
  }
}

function RowMessageView({ message }: { message: RowMessage }) {
  const { t, locale } = useLanguage();
  if (message.kind === 'conflict') {
    return (
      <p role="status" className="mb-1 mt-2 flex items-start gap-2 rounded-lg border border-border bg-chip-reviewing-bg px-3 py-2 text-sm text-fg" data-testid="feature-conflict">
        <Icon name="people" className="mt-0.5 size-4 shrink-0" />
        <span>{t('features.conflictNobody')}</span>
      </p>
    );
  }
  if (message.kind === 'pending') {
    return (
      <p role="status" className="mb-1 mt-2 flex items-start gap-2 rounded-lg border border-border bg-chip-pending-bg px-3 py-2 text-sm text-fg" data-testid="feature-sent-for-approval">
        <Icon name="clock" className="mt-0.5 size-4 shrink-0" />
        <span>
          {t(message.enabled ? 'features.pending.sentOn' : 'features.pending.sentOff')}{' '}
          <AppLink href={`/approvals/${encodeURIComponent(message.requestId)}`} className={`${linkClass} underline underline-offset-2`} data-testid="feature-sent-link">
            {t('features.pending.view')}
          </AppLink>
        </span>
      </p>
    );
  }
  if (message.kind === 'precondition') {
    return (
      <p role="alert" className="mb-1 mt-2 flex items-start gap-2 rounded-lg border border-warning-fg/60 bg-chip-pending-bg px-3 py-2 text-sm text-fg" data-testid="feature-precondition">
        <Icon name="alert" className="mt-0.5 size-4 shrink-0" />
        <span>{preconditionText(message.reason, locale, t('features.preconditionFallback'))}</span>
      </p>
    );
  }
  return (
    <p role="alert" className="mb-1 mt-2 flex items-start gap-2 rounded-lg border border-danger-border bg-danger-bg px-3 py-2 text-sm text-danger-fg" data-testid="feature-write-error">
      <Icon name="alert" className="mt-0.5 size-4 shrink-0" />
      <span>{message.message}</span>
    </p>
  );
}
