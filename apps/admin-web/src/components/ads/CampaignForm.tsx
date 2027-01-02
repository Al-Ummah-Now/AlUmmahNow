'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import {
  AD_IMAGE,
  AD_LANGUAGES,
  AD_LANGUAGE_LABELS,
  AD_LIMITS,
  AD_PLATFORMS_OPEN,
  AD_PLATFORM_LABELS,
  AD_SURFACES,
  AD_SURFACE_LABELS,
  AD_WEIGHTS,
  AD_WEIGHT_LABELS,
  MAX_ZOOM,
  newAdCampaignId,
  type AdCampaignView,
  type AdLanguage,
  type AdSponsorView,
  type AdText,
  type AdWeight,
  type ThumbnailCropSize,
} from '@al-ummah/shared-types';
import { ActionFeedback, ConfirmButton, ConfirmDialog } from '@/components/content/actions';
import { ThumbnailCropDialog, loadImageFile } from '@/components/content/ThumbnailCropDialog';
import { Notice } from '@/components/content/parts';
import { DateField } from '@/components/DateField';
import { FileButton } from '@/components/FileButton';
import { HelpCard } from '@/components/help/HelpCard';
import { Select } from '@/components/select/Select';
import { PageSave } from '@/components/settings';
import { cardClass, fieldClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/translate';
import { dropAdDraft, keepAdDraft, readAdDraft, type AdDraftPlace } from '@/lib/ads/draft';
import { adPictureZoom, adSponsorName, adsErrorText, adsFieldKey, campaignFormOf, campaignInput, newCampaignForm, type AdTextsForm, type CampaignForm as Typed } from '@/lib/ads/model';
import { createAdCampaign, proposeAdCampaign, updateAdCampaign, uploadAdImage } from '@/lib/api/ads';
import { AdCardPreview } from './AdCardPreview';
import { useAdsAction } from './useAdsAction';

const SIZE: ThumbnailCropSize = { width: AD_IMAGE.width, height: AD_IMAGE.height };
const NEW_AD = '/ads/new';
const button = 'py-2 px-4';
const compact = (c: string) => c.replace('py-3 px-6', button);

/** A label, its control, its help and what the server said about it. */
function Field({ label, help, problem, children, className = '' }: { label: string; help?: string; problem?: string; children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: true }) => ReactNode; className?: string }) {
  const { t } = useLanguage();
  const id = useId();
  const described = [help && `${id}-help`, problem && `${id}-problem`].filter(Boolean).join(' ');
  return (
    <div className={`flex flex-col gap-1 text-sm text-fg ${className}`}>
      <label htmlFor={id}>{label}</label>
      {children({ id, ...(described ? { 'aria-describedby': described } : {}), ...(problem ? { 'aria-invalid': true as const } : {}) })}
      {help && <span id={`${id}-help`} className="text-xs text-fg-muted">{help}</span>}
      {problem && <span id={`${id}-problem`} className="text-sm text-danger-fg" data-testid="ad-field-problem">{t(adsFieldKey(problem))}</span>}
    </div>
  );
}

function Choices<T extends string>({ legend, all, labels, picked, problem, onChange, testId }: { legend: string; all: readonly T[]; labels: Readonly<Record<T, AdText>>; picked: readonly T[]; problem?: string; onChange: (next: T[]) => void; testId: string }) {
  const { t, locale } = useLanguage();
  return (
    <fieldset data-testid={testId}>
      <legend className="text-sm font-medium text-fg">{legend}</legend>
      <div className="flex flex-wrap gap-x-5">
        {all.map((value) => (
          <label key={value} className="inline-flex min-h-11 items-center gap-2 text-sm text-fg">
            <input type="checkbox" className="h-4 w-4" checked={picked.includes(value)} onChange={(e) => onChange(all.filter((v) => (v === value ? e.target.checked : picked.includes(v))))} />
            {labels[value][locale]}
          </label>
        ))}
      </div>
      {problem && <p className="text-sm text-danger-fg" data-testid="ad-field-problem">{t(adsFieldKey(problem))}</p>}
    </fieldset>
  );
}

/** Writing a campaign, or a new version of one: "Save draft" keeps it, "Send for approval" also asks another admin. */
export function CampaignForm(props: { campaign?: AdCampaignView; sponsors: AdSponsorView[]; /** Whose words these are */ user: string }) {
  const router = useRouter();
  const pathname = usePathname();
  // A new campaign that was saved has its edit page's address, but Back brings the page for a new one back under it
  // (Next keeps the page with the history entry): an empty form there would make a second campaign
  const [stale] = useState(() => !props.campaign && pathname !== NEW_AD);
  useEffect(() => {
    if (stale) router.replace(pathname);
  }, [stale, router, pathname]);
  return stale ? null : <CampaignFields {...props} />;
}

function CampaignFields({ campaign, sponsors, user }: { campaign?: AdCampaignView; sponsors: AdSponsorView[]; user: string }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const { run, busy, error, setError } = useAdsAction({ atFields: true });
  const [form, setForm] = useState<Typed>(() => (campaign ? campaignFormOf(campaign) : newCampaignForm()));
  const [problems, setProblems] = useState<Record<string, string>>({});
  // Once it is stored (`updatedAt`), another press saves over it instead of creating a second one. The id is made here:
  // a save whose answer was lost is recognised when it is pressed again
  const [first] = useState(() => ({ id: campaign?.id ?? newAdCampaignId(), updatedAt: campaign?.updatedAt ?? null }));
  const saved = useRef<{ id: string; updatedAt: string | null }>(first);
  /** Where the draft is kept: this admin's, for the campaign of this page's address */
  const place = useRef<AdDraftPlace>({ user, campaign: campaign?.id });
  const reason = useRef('');
  const typed = useRef(form);
  // What is typed here and not stored: 'kept' came back from an earlier visit, 'conflict' was written over an older version
  const [unsaved, setUnsaved] = useState<'kept' | 'conflict' | null>(null);
  const [asking, setAsking] = useState(false);
  const [crop, setCrop] = useState<{ url: string; size: ThumbnailCropSize; filename: string } | null>(null);
  const ids = useId();
  const sponsor = sponsors.find((s) => s.id === form.sponsorId);

  const keep = () => keepAdDraft(place.current, { form: typed.current, ...saved.current, reason: reason.current });
  useEffect(() => {
    const draft = readAdDraft(place.current);
    if (!draft) return;
    saved.current = { id: draft.id, updatedAt: draft.updatedAt };
    reason.current = draft.reason;
    typed.current = draft.form;
    setForm(draft.form);
    setUnsaved('kept');
  }, []);

  const edit = (change: (f: Typed) => Typed) => {
    typed.current = change(typed.current);
    setForm(typed.current);
    keep();
  };
  const set = <K extends keyof Typed>(key: K, value: Typed[K]) => edit((f) => ({ ...f, [key]: value }));
  const setText = (language: AdLanguage, key: keyof AdTextsForm, value: string) => edit((f) => ({ ...f, texts: { ...f.texts, [language]: { ...f.texts[language], [key]: value } } }));
  const close = () => {
    if (crop) URL.revokeObjectURL(crop.url);
    setCrop(null);
  };

  async function choose(file: File | undefined) {
    if (!file) return;
    const loaded = await loadImageFile(file).catch(() => null);
    if (loaded && adPictureZoom(loaded.size) >= 1) {
      setError(null);
      setCrop({ ...loaded, filename: file.name });
      return;
    }
    if (loaded) URL.revokeObjectURL(loaded.url);
    setError(t(loaded ? 'ads.errors.image_small' : 'ads.errors.invalid_image'));
  }

  async function upload(file: File) {
    close();
    const body = new FormData();
    body.set('photo', file);
    const result = await run('image', () => uploadAdImage(body), { refresh: false });
    if (result.ok) edit((f) => ({ ...f, imageKey: result.data.key, imageUrl: result.data.url }));
  }

  /** Writes the form as a new campaign, or over the version it was written on. */
  async function store() {
    const input = campaignInput(typed.current);
    if (!saved.current.updatedAt) {
      const made = await createAdCampaign(saved.current.id, input);
      // Stored before, and only the answer was lost. The words may have changed since, so they are written over it
      if (!made.ok || !made.data.repeated) return made;
      saved.current.updatedAt = made.data.campaign.updatedAt;
    }
    return updateAdCampaign(saved.current.id, saved.current.updatedAt, input);
  }

  /** Stores the form; `note` also sends it for approval. Then the campaign's own page. */
  async function submit(note: string | null) {
    setProblems({});
    reason.current = note ?? '';
    keep();
    const stored = await run('save', store, { refresh: false });
    if (!stored.ok) {
      setProblems(stored.fields ?? {});
      if (stored.code === 'version_conflict') {
        setError(t('ads.form.conflict'));
        setUnsaved('conflict');
      }
      return;
    }
    const { campaign: next, link } = stored.data;
    saved.current = { id: next.id, updatedAt: next.updatedAt };
    dropAdDraft(place.current);
    if (place.current.campaign !== next.id) {
      // From here on this is that campaign's page: a reload, or a sign-in on the way, comes back to it
      place.current = { user, campaign: next.id };
      window.history.replaceState(null, '', `/ads/${encodeURIComponent(next.id)}/edit`);
    }
    let seen = link?.seen ?? true;
    if (note !== null) {
      // Sending can ask for a fresh sign-in, which leaves the page
      keep();
      const sent = await run('send', () => proposeAdCampaign(next.id, next.latest.revision, note), { refresh: false });
      if (!sent.ok) {
        setProblems(sent.fields ?? {});
        // What the form has no field for is said with the message
        setError(adsErrorText(sent, t, true));
        return;
      }
      dropAdDraft(place.current);
      seen = seen && (sent.data.link?.seen ?? true);
    }
    router.push(`/ads/${encodeURIComponent(next.id)}${seen ? '' : '?link=unseen'}`);
  }

  /** Forgets what is typed here and shows what is stored. */
  function startOver() {
    dropAdDraft(place.current);
    window.location.reload();
  }

  const heading = (key: MessageKey) => <h2 className="mb-3 text-lg font-semibold text-fg">{t(key)}</h2>;

  return (
    <>
    {/* Each dialog is a form of its own, so they are beside this one */}
    {unsaved && (
      <Notice tone={unsaved === 'conflict' ? 'warn' : 'info'} testId="ad-unsaved">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>{t(unsaved === 'conflict' ? 'ads.form.conflictKept' : 'ads.form.kept')}</span>
          <ConfirmButton label={t('ads.form.startOver')} title={t('ads.form.startOverTitle')} body={t('ads.form.startOverBody')} confirmLabel={t('ads.form.startOver')} danger disabled={busy !== null} testId="ad-start-over" onConfirm={startOver} />
        </div>
      </Notice>
    )}
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void submit(null);
      }}
      data-testid="ad-form"
    >
      <ActionFeedback error={error} message={null} testId="ad-feedback" />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="space-y-4">
          <HelpCard help="ads.words" className={cardClass}>
            {heading('ads.form.words')}
            <div className="grid gap-4 md:grid-cols-2">
              <Field label={t('ads.form.sponsor')} help={t(sponsors.length ? 'ads.form.sponsorHelp' : 'ads.form.noSponsors')} problem={problems.sponsorId ?? (sponsor?.refused ? 'refused' : undefined)}>
                {(p) => (
                  <Select {...p} className={`${fieldClass} w-full`} value={form.sponsorId} onChange={(e) => set('sponsorId', e.target.value)} data-testid="ad-sponsor">
                    <option value="">{t('ads.form.chooseSponsor')}</option>
                    {sponsors.map((s) => <option key={s.id} value={s.id}>{s.refused ? t('ads.form.refusedSponsor', { name: adSponsorName(s, locale) }) : adSponsorName(s, locale)}</option>)}
                  </Select>
                )}
              </Field>
              <Field label={t('ads.form.name')} help={t('ads.form.nameHelp')} problem={problems.name}>
                {(p) => <input {...p} className={fieldClass} dir="auto" maxLength={AD_LIMITS.campaignName} value={form.name} onChange={(e) => set('name', e.target.value)} data-testid="ad-name" />}
              </Field>
              {AD_LANGUAGES.map((language) => {
                const dir = language === 'ar' ? 'rtl' : 'ltr';
                const in_ = (key: 'headline' | 'body' | 'alt') => t(`ads.form.${key}.${language}` as MessageKey);
                // A language without any texts is one problem, shown at its first field
                const problem = (key: string) => problems[`texts.${language}.${key}`] ?? (key === 'headline' ? problems[`texts.${language}`] : undefined);
                return (
                  <div key={language} className="space-y-4">
                    <Field label={in_('headline')} problem={problem('headline')}>
                      {(p) => <input {...p} lang={language} dir={dir} className={fieldClass} maxLength={AD_LIMITS.headline} value={form.texts[language].headline} onChange={(e) => setText(language, 'headline', e.target.value)} data-testid={`ad-headline-${language}`} />}
                    </Field>
                    <Field label={in_('body')} problem={problem('body')}>
                      {(p) => <textarea {...p} rows={2} lang={language} dir={dir} className={fieldClass} maxLength={AD_LIMITS.body} value={form.texts[language].body} onChange={(e) => setText(language, 'body', e.target.value.replace(/\n/g, ' '))} data-testid={`ad-body-${language}`} />}
                    </Field>
                    <Field label={in_('alt')} help={t('ads.form.altHelp')} problem={problem('alt')}>
                      {(p) => <input {...p} lang={language} dir={dir} className={fieldClass} maxLength={AD_LIMITS.alt} value={form.texts[language].alt} onChange={(e) => setText(language, 'alt', e.target.value)} data-testid={`ad-alt-${language}`} />}
                    </Field>
                  </div>
                );
              })}
              <Field label={t('ads.form.link')} help={t('ads.form.linkHelp')} problem={problems.linkUrl}>
                {(p) => <input {...p} type="url" dir="ltr" className={fieldClass} maxLength={AD_LIMITS.url} value={form.linkUrl} onChange={(e) => set('linkUrl', e.target.value)} data-testid="ad-link-url" />}
              </Field>
              <div className="flex flex-col gap-1 text-sm text-fg">
                <span>{t('ads.form.picture')}</span>
                <div className="flex items-center gap-3">
                  {form.imageUrl && (
                    // eslint-disable-next-line @next/next/no-img-element -- served by our image host
                    <img src={form.imageUrl} alt="" className="h-14 w-24 rounded object-cover" />
                  )}
                  <FileButton
                    id={`${ids}-picture`}
                    accept="image/jpeg,image/png,image/webp"
                    disabled={busy !== null}
                    onChange={(e) => {
                      void choose(e.currentTarget.files?.[0]);
                      e.currentTarget.value = '';
                    }}
                    data-testid="ad-picture"
                  >
                    {busy === 'image' ? t('content.working') : t(form.imageUrl ? 'ads.form.changePicture' : 'ads.form.choosePicture')}
                  </FileButton>
                </div>
                <span className="text-xs text-fg-muted">{t('ads.form.pictureHelp')}</span>
                {problems.imageKey && <span className="text-sm text-danger-fg" data-testid="ad-field-problem">{t('ads.errors.no_file')}</span>}
              </div>
              <Field label={t('ads.form.paidByEn')} help={t('ads.form.paidByHelp')} problem={problems.paidByEn}>
                {(p) => <input {...p} lang="en" dir="ltr" className={fieldClass} maxLength={AD_LIMITS.sponsorName} value={form.paidByEn} onChange={(e) => set('paidByEn', e.target.value)} />}
              </Field>
              <Field label={t('ads.form.paidByAr')} problem={problems.paidByAr}>
                {(p) => <input {...p} lang="ar" dir="rtl" className={fieldClass} maxLength={AD_LIMITS.sponsorName} value={form.paidByAr} onChange={(e) => set('paidByAr', e.target.value)} />}
              </Field>
            </div>
          </HelpCard>
          <HelpCard help="ads.where" className={cardClass}>
            {heading('ads.form.where')}
            <div className="grid gap-4 md:grid-cols-2">
              <Choices legend={t('ads.facts.places')} all={AD_SURFACES} labels={AD_SURFACE_LABELS} picked={form.surfaces} problem={problems.surfaces} onChange={(v) => set('surfaces', v)} testId="ad-surfaces" />
              <Choices legend={t('ads.facts.languages')} all={AD_LANGUAGES} labels={AD_LANGUAGE_LABELS} picked={form.languages} problem={problems.languages} onChange={(v) => set('languages', v)} testId="ad-languages" />
              <div className="md:col-span-2">
                <Choices legend={t('ads.facts.platforms')} all={AD_PLATFORMS_OPEN} labels={AD_PLATFORM_LABELS} picked={form.platforms} problem={problems.platforms} onChange={(v) => set('platforms', v)} testId="ad-platforms" />
              </div>
              <Field label={t('ads.form.firstDay')} problem={problems.firstDay}>
                {(p) => <DateField id={p.id} aria-describedby={p['aria-describedby']} value={form.firstDay} onChange={(v) => set('firstDay', v ?? '')} testId="ad-first-day" />}
              </Field>
              <Field label={t('ads.form.lastDay')} help={t('ads.form.daysHelp')} problem={problems.lastDay}>
                {(p) => <DateField id={p.id} aria-describedby={p['aria-describedby']} value={form.lastDay} onChange={(v) => set('lastDay', v ?? '')} testId="ad-last-day" />}
              </Field>
              <Field label={t('ads.facts.weight')} help={t('ads.form.weightHelp')} problem={problems.weight}>
                {(p) => (
                  <Select {...p} className={`${fieldClass} w-full`} value={form.weight} onChange={(e) => set('weight', Number(e.target.value) as AdWeight)} data-testid="ad-weight">
                    {AD_WEIGHTS.map((w) => <option key={w} value={w}>{AD_WEIGHT_LABELS[w][locale]}</option>)}
                  </Select>
                )}
              </Field>
            </div>
            <p className="mt-3 text-sm text-fg-muted">{t('ads.form.never')}</p>
          </HelpCard>
        </div>
        <HelpCard as="aside" help="ads.preview" className={`${cardClass.replace('p-6', 'p-4')} self-start xl:sticky xl:top-20`}>
          {heading('ads.form.preview')}
          <div className="space-y-3">
            {AD_LANGUAGES.filter((language) => form.languages.includes(language)).map((language) => (
              <AdCardPreview
                key={language}
                name={AD_LANGUAGE_LABELS[language][locale]}
                ad={{ language, sponsor: sponsor ? adSponsorName(sponsor, language) : '', headline: form.texts[language].headline, body: form.texts[language].body.trim() || null, alt: form.texts[language].alt, imageUrl: form.imageUrl, linkUrl: form.linkUrl }}
              />
            ))}
          </div>
          <p className="mt-2 text-xs text-fg-muted">{t('ads.form.previewNote')}</p>
          <PageSave row className="!mt-4">
            <button type="button" className={compact(primaryButtonClass)} disabled={busy !== null} onClick={() => setAsking(true)} data-testid="ad-send">{t('ads.campaign.send')}</button>
            <button type="submit" className={compact(secondaryButtonClass)} disabled={busy !== null} data-testid="ad-save">{busy === 'save' ? t('content.working') : t('ads.form.saveDraft')}</button>
          </PageSave>
        </HelpCard>
      </div>
    </form>
    <ConfirmDialog
      open={asking}
      withReason
      reasonMinLength={1}
      reasonMaxLength={AD_LIMITS.reason}
      reasonHint={t('ads.campaign.sendHint')}
      firstReason={reason.current}
      title={t('ads.campaign.sendTitle', { name: form.name.trim() || t('ads.campaign.unnamed') })}
      body={t('ads.campaign.sendBody')}
      confirmLabel={t('ads.campaign.send')}
      testId="ad-send-ask"
      onCancel={() => setAsking(false)}
      onConfirm={(reason) => {
        setAsking(false);
        void submit(reason);
      }}
    />
    {crop && (
      <ThumbnailCropDialog
        src={crop.url}
        image={crop.size}
        video={SIZE}
        filename={crop.filename}
        words={{ title: t('ads.form.cropTitle'), help: t('ads.form.cropHelp') }}
        maxZoom={Math.min(MAX_ZOOM, adPictureZoom(crop.size))}
        onCancel={close}
        onConfirm={(file) => void upload(file)}
      />
    )}
    </>
  );
}
