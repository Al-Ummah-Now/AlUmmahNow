'use client';

/**
 * The Status page's forms (docs/status-page/README.md): post an incident or a
 * scheduled maintenance (en + ar), add updates (resolving closes it), delete
 * (restorable for 30 days), restore, delete permanently. Every change goes
 * through admin-api /api/status (status:manage).
 */
import { useId, useState } from 'react';
import { INCIDENT_IMPACTS, INCIDENT_STATUSES, MAINTENANCE_STATUSES, STATUS_COMPONENTS, STATUS_TEXT_LIMITS } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { type MessageKey } from '@/i18n/translate';
import { ActionFeedback, ConfirmButton, useContentAction } from '@/components/content/actions';
import { cardClass, fieldClass, primaryButtonClass } from '@/components/ui';
import { createIncident, deleteIncident, postIncidentUpdate, purgeIncident, restoreIncident } from '@/lib/api/status';
import type { StatusIncident } from '@/lib/api/status-types';
import { DateTimeField } from '@/components/DateField';
import { Select } from '@/components/select/Select';
import { LocalizedFieldPair } from '@/components/localized/LocalizedFieldPair';
import type { LocalizedPair } from '@/lib/localized';

import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { Sep } from '@/components/Sep';
import { HelpCard } from '@/components/help/HelpCard';
import { FormDialog, PageSave } from '@/components/settings';
type Kind = 'incident' | 'maintenance';
const labelClass = 'block text-sm font-medium text-fg mb-1';

function TextPair({
  prefix,
  kind,
  label,
  max,
  multiline,
  testId,
  value,
  onChange,
  disabled,
}: {
  prefix: string;
  kind: 'title' | 'body';
  label: string;
  max: number;
  multiline?: boolean;
  testId: string;
  value: LocalizedPair;
  onChange: (next: LocalizedPair) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const baseName = `${prefix}${kind === 'title' ? 'Title' : 'Body'}`;
  return (
    <div>
      <input type="hidden" name={`${baseName}En`} value={value.en} />
      <input type="hidden" name={`${baseName}Ar`} value={value.ar} />
      <LocalizedFieldPair
        id={id}
        label={label}
        field={kind === 'title' ? 'status.title' : 'status.body'}
        value={value}
        onChange={onChange}
        multiline={multiline}
        rows={3}
        maxLength={max}
        required
        disabled={disabled}
        testId={testId}
        inputTestIds={{ en: `${testId}-en`, ar: `${testId}-ar` }}
      />
    </div>
  );
}

export function NewIncidentForm() {
  const { t, locale } = useLanguage();
  const { run, busy, error, message } = useContentAction();
  const [kind, setKind] = useState<Kind>('incident');
  const [titlePair, setTitlePair] = useState<LocalizedPair>({ en: '', ar: '' });
  const [bodyPair, setBodyPair] = useState<LocalizedPair>({ en: '', ar: '' });
  const statuses = kind === 'maintenance' ? MAINTENANCE_STATUSES : INCIDENT_STATUSES;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const d = new FormData(form);
    const components = d.getAll('components').map(String);
    if (!components.length) return;
    const local = (v: FormDataEntryValue | null) => (v ? new Date(String(v)).toISOString() : undefined);
    const done = await run(
      'create',
      () =>
        createIncident({
          kind,
          titleEn: titlePair.en,
          titleAr: titlePair.ar,
          bodyEn: bodyPair.en,
          bodyAr: bodyPair.ar,
          status: String(d.get('status') ?? ''),
          impact: kind === 'incident' ? String(d.get('impact') ?? '') : undefined,
          components,
          startsAt: local(d.get('startsAt')),
          endsAt: local(d.get('endsAt')),
        }),
      { success: t(kind === 'incident' ? 'statusPage.created' : 'statusPage.maintenanceCreated') },
    );
    if (done) {
      form.reset();
      setTitlePair({ en: '', ar: '' });
      setBodyPair({ en: '', ar: '' });
    }
  }

  return (
    <HelpCard help="status.new" className={cardClass} aria-labelledby="status-new-title" data-testid="status-new">
      <h2 id="status-new-title" className="text-lg font-semibold text-fg mb-3">{t('statusPage.new.title')}</h2>
      <form onSubmit={submit} className="space-y-4" data-testid="status-new-form">
        <fieldset>
          <legend className={labelClass}>{t('statusPage.new.kind')}</legend>
          <div className="flex flex-wrap gap-4">
            {(['incident', 'maintenance'] as const).map((k) => (
              <label key={k} className="inline-flex items-center gap-2 text-fg">
                <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} data-testid={`status-kind-${k}`} />
                {t(`statusPage.kinds.${k}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <TextPair prefix="new" kind="title" label={t('statusPage.new.fieldTitle')} max={STATUS_TEXT_LIMITS.title} testId="status-title" value={titlePair} onChange={setTitlePair} disabled={busy !== null} />
        <TextPair prefix="new" kind="body" label={t('statusPage.new.fieldMessage')} max={STATUS_TEXT_LIMITS.body} multiline testId="status-body" value={bodyPair} onChange={setBodyPair} disabled={busy !== null} />
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div>
            <label htmlFor="status-status" className={labelClass}>{t('statusPage.new.status')}</label>
            <Select id="status-status" name="status" className={`${fieldClass} w-full`} key={kind} data-testid="status-status">
              {statuses.map((s) => <option key={s} value={s}>{t(`statusPage.statuses.${s}` as MessageKey)}</option>)}
            </Select>
          </div>
          {kind === 'incident' && (
            <div>
              <label htmlFor="status-impact" className={labelClass}>{t('statusPage.new.impact')}</label>
              <Select id="status-impact" name="impact" defaultValue="partial" className={`${fieldClass} w-full`} data-testid="status-impact">
                {INCIDENT_IMPACTS.map((s) => <option key={s} value={s}>{t(`statusPage.impacts.${s}` as MessageKey)}</option>)}
              </Select>
            </div>
          )}
        </div>
        {kind === 'maintenance' && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <label htmlFor="status-starts" className={labelClass}>{t('statusPage.new.startsAt')}</label>
              <DateTimeField id="status-starts" name="startsAt" required className="w-full" testId="status-starts" />
            </div>
            <div>
              <label htmlFor="status-ends" className={labelClass}>{t('statusPage.new.endsAt')}</label>
              <DateTimeField id="status-ends" name="endsAt" required className="w-full" testId="status-ends" />
            </div>
            <p className="text-sm text-fg-muted md:col-span-2">{t('statusPage.new.localTime')}</p>
          </div>
        )}
        <fieldset>
          <legend className={labelClass}>{t('statusPage.new.components')}</legend>
          <p className="text-sm text-fg-muted mb-2">{t('statusPage.new.componentsNote')}</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {STATUS_COMPONENTS.map((c) => (
              <label key={c.id} className="inline-flex items-center gap-2 text-fg">
                <input type="checkbox" name="components" value={c.id} data-testid={`status-component-${c.id}`} />
                {c[locale === 'ar' ? 'ar' : 'en']}
                {!c.public && <span className="text-xs text-fg-muted">({t('statusPage.adminOnly')})</span>}
              </label>
            ))}
          </div>
        </fieldset>
        <PageSave>
          <ActionFeedback error={error} message={message} testId="status-new-feedback" />
                <button type="submit" className={primaryButtonClass} disabled={busy !== null} data-testid="status-new-submit">
            {busy === 'create' ? t('content.working') : t(kind === 'incident' ? 'statusPage.new.postIncident' : 'statusPage.new.schedule')}
          </button>
        </PageSave>
      </form>
    </HelpCard>
  );
}

/** In its dialog on the incident's card; closes when the update is posted. */
function UpdateForm({ incident, onDone }: { incident: StatusIncident; onDone: () => void }) {
  const { t } = useLanguage();
  const { run, busy, error } = useContentAction();
  const [bodyPair, setBodyPair] = useState<LocalizedPair>({ en: '', ar: '' });
  const statuses = incident.kind === 'maintenance' ? MAINTENANCE_STATUSES : INCIDENT_STATUSES;
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const done = await run(
      `update:${incident.id}`,
      () =>
        postIncidentUpdate(incident.id, {
          status: String(d.get('status') ?? ''),
          bodyEn: bodyPair.en,
          bodyAr: bodyPair.ar,
          ...(incident.kind === 'incident' ? { impact: String(d.get('impact') ?? incident.impact) } : {}),
        }),
      { success: t('statusPage.updated') },
    );
    if (done) onDone();
  }
  return (
    <form onSubmit={submit} className="space-y-3" data-testid={`status-update-form-${incident.id}`}>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div>
          <label htmlFor={`st-${incident.id}`} className={labelClass}>{t('statusPage.new.status')}</label>
          <Select id={`st-${incident.id}`} name="status" defaultValue={incident.status} className={`${fieldClass} w-full`} data-testid="status-update-status">
            {statuses.map((s) => <option key={s} value={s}>{t(`statusPage.statuses.${s}` as MessageKey)}</option>)}
          </Select>
        </div>
        {incident.kind === 'incident' && (
          <div>
            <label htmlFor={`im-${incident.id}`} className={labelClass}>{t('statusPage.new.impact')}</label>
            <Select id={`im-${incident.id}`} name="impact" defaultValue={incident.impact} className={`${fieldClass} w-full`}>
              {INCIDENT_IMPACTS.map((s) => <option key={s} value={s}>{t(`statusPage.impacts.${s}` as MessageKey)}</option>)}
            </Select>
          </div>
        )}
      </div>
      <TextPair prefix="upd" kind="body" label={t('statusPage.new.fieldMessage')} max={STATUS_TEXT_LIMITS.body} multiline testId="status-update-body" value={bodyPair} onChange={setBodyPair} disabled={busy !== null} />
      <ActionFeedback error={error} message={null} />
      <button type="submit" className={primaryButtonClass} disabled={busy !== null} data-testid="status-update-submit">
        {busy ? t('content.working') : t('statusPage.update.post')}
      </button>
    </form>
  );
}

export function IncidentCard({ incident, open }: { incident: StatusIncident; open: boolean }) {
  const { t, locale } = useLanguage();
  const { run, busy, error, message } = useContentAction();
  const title = locale === 'ar' ? incident.titleAr : incident.titleEn;
  const names = incident.components.map((id) => STATUS_COMPONENTS.find((c) => c.id === id)?.[locale === 'ar' ? 'ar' : 'en'] ?? id);
  return (
    <HelpCard as="article" help="status.incident" className={`${cardClass} mb-4`} data-testid="status-incident" data-id={incident.id} data-status={incident.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="own-dir text-lg font-semibold text-fg" dir="auto">{title}</h3>
          <p className="text-sm text-fg-muted">
            {t(`statusPage.kinds.${incident.kind}`)}<Sep />{t(`statusPage.statuses.${incident.status}` as MessageKey)}
            {incident.kind === 'incident' && <><Sep />{t(`statusPage.impacts.${incident.impact}` as MessageKey)}</>}
          </p>
          <p className="text-sm text-fg-muted">{t('statusPage.affected', { list: names.join(locale === 'ar' ? '، ' : ', ') })}</p>
          {incident.kind === 'maintenance' && incident.endsAt && (
            <p className="text-sm text-fg-muted">{fillNodes(t('statusPage.window'), { from: <LocalTime value={incident.startsAt} withTime />, to: <LocalTime value={incident.endsAt} withTime /> })}</p>
          )}
        </div>
        <ConfirmButton
          label={t('statusPage.delete')}
          title={t('statusPage.deleteTitle', { name: title })}
          body={t('statusPage.deleteBody')}
          confirmLabel={t('statusPage.delete')}
          danger
          busy={busy === 'delete'}
          disabled={busy !== null}
          testId={`status-delete-${incident.id}`}
          onConfirm={() => run('delete', () => deleteIncident(incident.id), { success: t('statusPage.deleted') })}
        />
      </div>
      <ActionFeedback error={error} message={message} />
      <ol className="mt-3 space-y-2" aria-label={t('statusPage.updatesLabel')}>
        {(incident.updates ?? []).map((u) => (
          <li key={u.id} className="border-s-2 border-border ps-3">
            <p className="text-sm text-fg-muted">
              <strong className="text-fg">{t(`statusPage.statuses.${u.status}` as MessageKey)}</strong><Sep /><LocalTime value={u.createdAt} withTime />
            </p>
            <p className="whitespace-pre-line text-fg" dir="auto">{locale === 'ar' ? u.bodyAr : u.bodyEn}</p>
          </li>
        ))}
      </ol>
      {open && (
        <div className="mt-4">
          <FormDialog label={t('statusPage.update.title')} title={t('statusPage.update.title')} testId={`status-update-${incident.id}`}>
            {(close) => <UpdateForm incident={incident} onDone={close} />}
          </FormDialog>
        </div>
      )}
    </HelpCard>
  );
}

export function DeletedIncidents({ items }: { items: StatusIncident[] }) {
  const { t, locale } = useLanguage();
  const { run, busy, error, message } = useContentAction();
  if (!items.length) return <p className="text-fg-muted" data-testid="status-deleted-empty">{t('statusPage.deletedEmpty')}</p>;
  return (
    <div>
      <ActionFeedback error={error} message={message} />
      <ul className="space-y-3">
        {items.map((i) => {
          const title = locale === 'ar' ? i.titleAr : i.titleEn;
          return (
            <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3" data-testid="status-deleted-row" data-id={i.id}>
              <div>
                <p className="own-dir font-medium text-fg" dir="auto">{title}</p>
                {i.purgeAfter && <p className="text-sm text-fg-muted">{fillNodes(t('statusPage.purgeAfter'), { date: <LocalTime value={i.purgeAfter} /> })}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                <ConfirmButton
                  label={t('statusPage.restore')}
                  title={t('statusPage.restoreTitle', { name: title })}
                  body={t('statusPage.restoreBody')}
                  confirmLabel={t('statusPage.restore')}
                  busy={busy === `restore:${i.id}`}
                  disabled={busy !== null}
                  testId={`status-restore-${i.id}`}
                  onConfirm={() => run(`restore:${i.id}`, () => restoreIncident(i.id), { success: t('statusPage.restored') })}
                />
                <ConfirmButton
                  label={t('statusPage.purge')}
                  title={t('statusPage.purgeTitle', { name: title })}
                  body={t('statusPage.purgeBody')}
                  confirmLabel={t('statusPage.purge')}
                  danger
                  busy={busy === `purge:${i.id}`}
                  disabled={busy !== null}
                  testId={`status-purge-${i.id}`}
                  onConfirm={() => run(`purge:${i.id}`, () => purgeIncident(i.id), { success: t('statusPage.purged') })}
                />
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
