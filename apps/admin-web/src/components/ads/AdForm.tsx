'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { AD_PRIORITIES, AD_PRIORITY_LABELS, AD_SURFACES, AD_SURFACE_LABELS, newAdId, type AdPriority, type AdView } from '@al-ummah/shared-types';
import { ActionFeedback } from '@/components/content/actions';
import { DateField } from '@/components/DateField';
import { FileButton } from '@/components/FileButton';
import { Select } from '@/components/select/Select';
import { PageSave } from '@/components/settings';
import { fieldClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { prepareAdMedia, type AdFiles } from '@/lib/ads/media-file';
import { adFormOf, adLinkName, adsProblemKey, adsProblems } from '@/lib/ads/model';
import { saveAd } from '@/lib/api/ads';
import { AdCardPreview } from './AdCardPreview';
import { useAdsAction } from './useAdsAction';

export function AdForm({ ad, onDone }: { ad?: AdView; onDone: () => void }) {
  const { t, locale } = useLanguage();
  const id = useId();
  const { run, busy, error } = useAdsAction();
  // Made here, so that a save which is pressed again after a lost answer is the same ad
  const [adId] = useState(() => ad?.id ?? newAdId());
  const [files, setFiles] = useState<AdFiles | null>(null);
  const [reading, setReading] = useState(false);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const link = useRef<HTMLInputElement>(null);
  const [form, setForm] = useState(() => adFormOf(ad));
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((f) => ({ ...f, [key]: value }));
  // The browser's own addresses of a chosen file, given back once another one is shown
  useEffect(() => {
    if (!files || !form.media) return undefined;
    const { image, video } = form.media;
    return () => [image, video].forEach((url) => url && URL.revokeObjectURL(url));
  }, [files, form.media]);

  async function choose(input: HTMLInputElement) {
    const file = input.files?.[0];
    // The same file can be chosen again
    input.value = '';
    if (!file) return;
    setReading(true);
    const ready = await prepareAdMedia(file);
    setReading(false);
    setProblems(({ media: _, ...others }) => ('problem' in ready ? { ...others, media: ready.problem } : others));
    if ('problem' in ready) return;
    setFiles(ready.files);
    set('media', ready.media);
  }

  async function save() {
    if (!form.media) return setProblems({ media: 'required' });
    setProblems({});
    const { media: _, firstDay, lastDay, ...rest } = form;
    const body = new FormData();
    body.set('ad', JSON.stringify({ ...rest, id: adId, link: form.link.trim(), firstDay: firstDay || null, lastDay: lastDay || null }));
    if (files) body.set('image', files.image);
    if (files?.video) body.set('video', files.video);
    const result = await run('save', () => saveAd(ad ? ad.id : null, body));
    if (result.ok) return onDone();
    const found = adsProblems(result);
    setProblems(found);
    if (found.link) link.current?.focus();
  }

  const wrong = (field: string) => problems[field] && <p id={`${id}-${field}-problem`} role="alert" className="text-sm text-danger-fg" data-testid={`ad-problem-${field}`}>{t(adsProblemKey(problems[field]))}</p>;
  const described = (field: string, by?: string) => [problems[field] && `${id}-${field}-problem`, by].filter(Boolean).join(' ') || undefined;
  const dates = problems.firstDay ? 'firstDay' : 'lastDay';
  const label = 'text-sm font-medium text-fg';
  const hint = 'text-xs text-fg-muted';
  return (
    <form noValidate onSubmit={(e) => { e.preventDefault(); void save(); }} data-testid="ad-form">
      <div className="grid gap-x-8 gap-y-5 md:grid-cols-[minmax(0,1fr)_20rem] md:grid-rows-[auto_1fr]">
        <div className="flex flex-col gap-1">
          <span className={label}>{t('ads.form.media')}</span>
          <div><FileButton id={`${id}-media`} accept="image/jpeg,image/png,image/webp,video/mp4" disabled={busy || reading} aria-describedby={described('media', `${id}-media-help`)} onChange={(e) => void choose(e.target)} data-testid="ad-media">{t(reading ? 'content.working' : form.media ? 'ads.form.changeMedia' : 'ads.form.chooseMedia')}</FileButton></div>
          <span id={`${id}-media-help`} className={hint}>{t('ads.form.mediaHelp')}</span>
          {wrong('media')}
        </div>
        <div className="md:col-start-2 md:row-span-2 md:row-start-1">
          <AdCardPreview media={form.media} name={ad && form.link === ad.link ? ad.name : adLinkName(form.link)} />
        </div>
        <div className="space-y-5 md:col-start-1">
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-link`} className={label}>{t('ads.form.link')}</label>
            <input ref={link} id={`${id}-link`} type="url" aria-invalid={!!problems.link || undefined} aria-describedby={described('link')} dir="ltr" placeholder="https://" className={fieldClass} value={form.link} onChange={(e) => set('link', e.target.value)} data-testid="ad-link-url" />
            {wrong('link')}
          </div>
          <fieldset aria-describedby={described('surfaces')}>
            <legend className={label}>{t('ads.form.position')}</legend>
            <div className="flex flex-wrap gap-x-6">
              {AD_SURFACES.map((s) => (
                <label key={s} className="inline-flex min-h-11 items-center gap-2 text-sm text-fg">
                  <input type="checkbox" className="h-4 w-4" checked={form.surfaces.includes(s)} onChange={(e) => set('surfaces', AD_SURFACES.filter((v) => (v === s ? e.target.checked : form.surfaces.includes(v))))} />
                  {AD_SURFACE_LABELS[s][locale]}
                </label>
              ))}
            </div>
            {wrong('surfaces')}
          </fieldset>
          <fieldset aria-describedby={described(dates, `${id}-when`)}>
            <legend className={`${label} mb-1`}>{t('ads.form.schedule')}</legend>
            <div className="grid grid-cols-2 gap-3">
              {(['firstDay', 'lastDay'] as const).map((day) => (
                <div key={day} className="flex min-w-0 flex-col gap-1">
                  <label htmlFor={`${id}-${day}`} className={hint}>{t(`ads.form.${day}`)}</label>
                  <DateField id={`${id}-${day}`} value={form[day]} onChange={(v) => set(day, v ?? '')} testId={`ad-${day}`} />
                </div>
              ))}
            </div>
            <p id={`${id}-when`} className={`${hint} mt-1`}>{t('ads.form.scheduleHelp')}</p>
            {wrong(dates)}
          </fieldset>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${id}-priority`} className={label}>{t('ads.form.priority')}</label>
            <Select id={`${id}-priority`} className={`${fieldClass} w-full`} aria-describedby={`${id}-first`} value={form.priority} onChange={(e) => set('priority', e.target.value as AdPriority)} data-testid="ad-priority">
              {AD_PRIORITIES.map((p) => <option key={p} value={p}>{AD_PRIORITY_LABELS[p][locale]}</option>)}
            </Select>
            <span id={`${id}-first`} className={hint}>{t('ads.form.priorityHelp')}</span>
          </div>
        </div>
      </div>
      <PageSave>
        <ActionFeedback error={Object.keys(problems).length ? null : error} message={null} testId="ad-feedback" />
        {ad && !ad.on && <span className={hint}>{t('ads.form.turnsOn')}</span>}
        <button type="submit" className={primaryButtonClass} disabled={busy || reading} data-testid="ad-save">{busy ? t('content.working') : t('ads.form.save')}</button>
      </PageSave>
    </form>
  );
}
