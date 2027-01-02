'use client';

import { useId, useState } from 'react';
import { AD_LIMITS, adReasonText, type AdSponsorInput, type AdSponsorView } from '@al-ummah/shared-types';
import { ActionFeedback, ConfirmButton } from '@/components/content/actions';
import { Chip, smallButtonClass } from '@/components/content/parts';
import { DataTable } from '@/components/list/DataTable';
import { Select } from '@/components/select/Select';
import { EditorDialog, FormDialog, PageSave } from '@/components/settings';
import { fieldClass, linkClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { adSponsorName, adsFieldKey, sponsorInputOf } from '@/lib/ads/model';
import { acceptAdSponsor, createAdSponsor, deleteAdSponsor, updateAdSponsor } from '@/lib/api/ads';
import { RestoreButton } from './CampaignActions';
import { useAdsAction } from './useAdsAction';

const EMPTY: AdSponsorInput = { nameEn: '', nameAr: '', website: '', kind: 'sponsor', internalNote: null };

function SponsorForm({ sponsor, onDone }: { sponsor?: AdSponsorView; onDone: () => void }) {
  const { t } = useLanguage();
  const id = useId();
  const { run, busy, error } = useAdsAction({ atFields: true });
  const [form, setForm] = useState(sponsor ? sponsorInputOf(sponsor) : EMPTY);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const set = <K extends keyof AdSponsorInput>(key: K, value: AdSponsorInput[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setProblems({});
    const result = await run('save', () => (sponsor ? updateAdSponsor(sponsor.id, sponsor.updatedAt, form) : createAdSponsor(form)));
    if (result.ok) onDone();
    else setProblems(result.fields ?? {});
  }

  const problem = (key: string) => problems[key] && <span id={`${id}-${key}`} className="text-sm text-danger-fg" data-testid="ad-field-problem">{t(adsFieldKey(problems[key]))}</span>;
  const about = (key: string) => (problems[key] ? { 'aria-invalid': true as const, 'aria-describedby': `${id}-${key}` } : {});
  return (
    <form onSubmit={(e) => void save(e)} noValidate className="space-y-4" data-testid="ad-sponsor-form">
      <ActionFeedback error={error} message={null} />
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('ads.sponsors.nameEn')}
        <input {...about('nameEn')} lang="en" dir="ltr" className={fieldClass} maxLength={AD_LIMITS.sponsorName} value={form.nameEn} onChange={(e) => set('nameEn', e.target.value)} data-testid="ad-sponsor-name-en" />
        {problem('nameEn')}
      </label>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('ads.sponsors.nameAr')}
        <input {...about('nameAr')} lang="ar" dir="rtl" className={fieldClass} maxLength={AD_LIMITS.sponsorName} value={form.nameAr} onChange={(e) => set('nameAr', e.target.value)} data-testid="ad-sponsor-name-ar" />
        {problem('nameAr')}
      </label>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('ads.sponsors.website')}
        <input {...about('website')} type="url" dir="ltr" className={fieldClass} maxLength={AD_LIMITS.url} value={form.website} onChange={(e) => set('website', e.target.value)} data-testid="ad-sponsor-website" />
        <span className="text-xs text-fg-muted">{t('ads.sponsors.websiteHelp')}</span>
        {problem('website')}
      </label>
      <div className="flex flex-col gap-1 text-sm text-fg">
        <label htmlFor={`${id}-kind`}>{t('ads.sponsors.kind')}</label>
        <Select id={`${id}-kind`} className={`${fieldClass} w-full`} value={form.kind} onChange={(e) => set('kind', e.target.value as AdSponsorInput['kind'])} data-testid="ad-sponsor-kind">
          <option value="sponsor">{t('ads.sponsors.kinds.sponsor')}</option>
          <option value="own">{t('ads.sponsors.kinds.own')}</option>
        </Select>
      </div>
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('ads.sponsors.note')}
        <textarea {...about('internalNote')} rows={3} dir="auto" className={fieldClass} maxLength={AD_LIMITS.note} value={form.internalNote ?? ''} onChange={(e) => set('internalNote', e.target.value)} data-testid="ad-sponsor-note" />
        <span className="text-xs text-fg-muted">{t('ads.sponsors.noteHelp')}</span>
        {problem('internalNote')}
      </label>
      {sponsor && <p className="text-sm text-fg-muted">{t('ads.sponsors.editNote')}</p>}
      <PageSave>
        <button type="submit" className={primaryButtonClass} disabled={busy !== null} data-testid="ad-sponsor-save">{busy ? t('content.working') : t('ads.sponsors.save')}</button>
      </PageSave>
    </form>
  );
}

export function AddSponsor() {
  const { t } = useLanguage();
  return (
    <FormDialog label={t('ads.sponsors.add')} title={t('ads.sponsors.add')} testId="ad-sponsor-add">
      {(close) => <SponsorForm onDone={close} />}
    </FormDialog>
  );
}

function SponsorRowActions({ sponsor: s, onEdit }: { sponsor: AdSponsorView; onEdit: () => void }) {
  const { t, locale } = useLanguage();
  const { run, busy, error } = useAdsAction();
  if (s.deletedAt) return <RestoreButton kind="sponsor" id={s.id} />;
  return (
    <div>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={smallButtonClass} aria-haspopup="dialog" onClick={onEdit} data-testid="ad-sponsor-edit">{t('ads.campaign.edit')}</button>
        {s.refused && (
          <ConfirmButton
            label={t('ads.sponsors.accept')}
            busy={busy !== null}
            withReason
            reasonMinLength={1}
            reasonMaxLength={AD_LIMITS.reason}
            reasonHint={t('ads.campaign.reasonHint')}
            title={t('ads.sponsors.acceptTitle', { name: adSponsorName(s, locale) })}
            body={t('ads.sponsors.acceptBody')}
            confirmLabel={t('ads.sponsors.accept')}
            testId="ad-sponsor-accept"
            onConfirm={(reason) => run('accept', () => acceptAdSponsor(s.id, reason))}
          />
        )}
        <ConfirmButton
          label={t('ads.campaign.delete')}
          busy={busy !== null}
          danger
          title={t('ads.campaign.deleteTitle', { name: adSponsorName(s, locale) })}
          body={t('ads.sponsors.deleteBody')}
          confirmLabel={t('ads.campaign.delete')}
          testId="ad-sponsor-delete"
          onConfirm={() => run('delete', () => deleteAdSponsor(s.id))}
        />
      </div>
      <ActionFeedback error={error} message={null} />
    </div>
  );
}

export function SponsorsTable({ sponsors, canManage }: { sponsors: AdSponsorView[]; canManage: boolean }) {
  const { t, locale } = useLanguage();
  const [editing, setEditing] = useState<AdSponsorView | null>(null);
  return (
    <>
      <DataTable
        rows={sponsors}
        caption={t('ads.tabs.sponsors')}
        testId="ad-sponsors"
        columns={[
          {
            id: 'name',
            header: t('ads.facts.sponsor'),
            primary: true,
            cell: (s) => (
              <>
                <p className="font-semibold text-fg [overflow-wrap:anywhere]">{adSponsorName(s, locale)}</p>
                <a href={s.website} target="_blank" rel="noopener noreferrer" dir="ltr" className={`${linkClass} text-sm [overflow-wrap:anywhere]`}>{s.website}</a>
                {s.internalNote && <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg-muted" dir="auto">{s.internalNote}</p>}
              </>
            ),
          },
          {
            id: 'kind',
            header: t('ads.sponsors.kind'),
            width: 'md:w-44',
            cell: (s) => (
              <span className="inline-flex flex-wrap gap-1">
                <Chip tone={s.kind === 'own' ? 'info' : 'neutral'} help="ads.sponsor-kind">{t(`ads.sponsors.kinds.${s.kind}`)}</Chip>
                {s.refused && <Chip tone="bad" help="ads.sponsor-refused" detail={adReasonText(s.refused.reason, locale)}>{t('ads.sponsors.refused')}</Chip>}
              </span>
            ),
          },
          ...(canManage ? [{ id: 'actions', header: <span className="sr-only">{t('ads.campaign.actions')}</span>, footer: true, align: 'end' as const, width: 'md:w-48', cell: (s: AdSponsorView) => <SponsorRowActions sponsor={s} onEdit={() => setEditing(s)} /> }] : []),
        ]}
      />
      {editing && (
        <EditorDialog title={t('ads.sponsors.editTitle')} testId="ad-sponsor" onClose={() => setEditing(null)}>
          <SponsorForm sponsor={editing} onDone={() => setEditing(null)} />
        </EditorDialog>
      )}
    </>
  );
}
