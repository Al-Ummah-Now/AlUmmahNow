'use client';

import { useId, useState } from 'react';
import { AD_LIMITS, AD_PLATFORM_LABELS, type AdExclusionType, type AdExclusionView, type AdPlatformView } from '@al-ummah/shared-types';
import Link from '@/components/AppLink';
import { ActionFeedback, ConfirmButton } from '@/components/content/actions';
import { UserName } from '@/components/audit/UserName';
import { HelpCard } from '@/components/help/HelpCard';
import { LocalTime } from '@/components/LocalTime';
import { Autocomplete } from '@/components/search/Autocomplete';
import { FormDialog, PageSave } from '@/components/settings';
import { Switch } from '@/components/Switch';
import { cardClass, fieldClass, linkClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { adsErrorKey } from '@/lib/ads/model';
import { addAdExclusion, removeAdExclusion, setAdPlatform } from '@/lib/api/ads';
import { useAdsAction } from './useAdsAction';

/** Which platforms get ads while the `ads` switch is on. */
export function AdPlatforms({ platforms, canManage }: { platforms: AdPlatformView[]; canManage: boolean }) {
  const { t, locale } = useLanguage();
  const { run, busy, error } = useAdsAction();
  const [rows, setRows] = useState(platforms);
  return (
    <HelpCard help="ads.platforms" className={`${cardClass} mb-4`} aria-labelledby="ads-platforms">
      <h2 id="ads-platforms" tabIndex={-1} className="text-lg font-semibold text-fg">{t('ads.facts.platforms')}</h2>
      <p className="mb-4 mt-1 text-sm text-fg-muted">{t('ads.places.platformsHint')}</p>
      <ActionFeedback error={error} message={null} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((p) => (
          <Switch
            key={p.platform}
            setting={`ads-platforms.${p.platform}`}
            testId={`ads-platform-${p.platform}`}
            label={AD_PLATFORM_LABELS[p.platform][locale]}
            help={p.open ? undefined : t('ads.places.notOpen')}
            checked={p.enabled}
            disabled={!canManage || !p.open || busy !== null}
            onChange={async (on) => {
              const result = await run(p.platform, () => setAdPlatform(p.platform, on));
              if (result.ok) setRows(result.data.platforms);
            }}
          />
        ))}
      </div>
    </HelpCard>
  );
}

function ExclusionForm({ onDone }: { onDone: () => void }) {
  const { t } = useLanguage();
  const name = useId();
  const { run, busy, error, setError } = useAdsAction();
  const [type, setType] = useState<AdExclusionType>('channel');
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!target) return setError(t(adsErrorKey({ code: 'invalid_target' })));
    if (!reason.trim()) return setError(t(adsErrorKey({ code: 'invalid_reason' })));
    if ((await run('add', () => addAdExclusion({ type, target, reason }))).ok) onDone();
  }

  return (
    <form onSubmit={(e) => void add(e)} noValidate className="space-y-4" data-testid="ad-exclusion-form">
      <ActionFeedback error={error} message={null} />
      <fieldset>
        <legend className="text-sm text-fg">{t('ads.places.kind')}</legend>
        <div className="flex gap-5">
          {(['channel', 'video'] as const).map((k) => (
            <label key={k} className="inline-flex min-h-11 items-center gap-2 text-sm text-fg">
              <input
                type="radio"
                name={name}
                checked={type === k}
                onChange={() => {
                  setType(k);
                  setTarget('');
                }}
                data-testid={`ad-exclusion-${k}`}
              />
              {t(`ads.places.kinds.${k}`)}
            </label>
          ))}
        </div>
      </fieldset>
      <Autocomplete key={type} kind={type} mode="pick" label={t(`ads.places.pick.${type}`)} showIds={false} initialResults onChange={(id) => setTarget(id)} testId="ad-exclusion-target" />
      <label className="flex flex-col gap-1 text-sm text-fg">
        {t('ads.places.reason')}
        <input className={fieldClass} dir="auto" maxLength={AD_LIMITS.reason} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="ad-exclusion-reason" />
        <span className="text-xs text-fg-muted">{t('ads.campaign.reasonHint')}</span>
      </label>
      <PageSave>
        <button type="submit" className={primaryButtonClass} disabled={busy !== null} data-testid="ad-exclusion-save">{t('ads.places.add')}</button>
      </PageSave>
    </form>
  );
}

/** The videos and channels an admin keeps ads away from. */
export function AdExclusions({ exclusions, canManage }: { exclusions: AdExclusionView[]; canManage: boolean }) {
  const { t, locale } = useLanguage();
  const { run, busy, error } = useAdsAction();
  return (
    <HelpCard help="ads.exclusions" className={cardClass} aria-labelledby="ads-exclusions">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h2 id="ads-exclusions" className="text-lg font-semibold text-fg">{t('ads.places.offTitle')}</h2>
          <p className="mt-1 text-sm text-fg-muted">{t('ads.places.offHint')}</p>
        </div>
        {canManage && (
          <FormDialog label={t('ads.places.addOpen')} title={t('ads.places.addOpen')} testId="ad-exclusion-add">
            {(close) => <ExclusionForm onDone={close} />}
          </FormDialog>
        )}
      </div>
      <ActionFeedback error={error} message={null} />
      {exclusions.length === 0 ? (
        <p className="mt-4 text-fg-muted" data-testid="ad-exclusions-empty">{t('ads.places.empty')}</p>
      ) : (
        <ul className="mt-4 divide-y divide-border" data-testid="ad-exclusions">
          {exclusions.map((x) => {
            const name = x.titleLocalized?.[locale]?.trim() || x.title?.trim() || t('ads.places.gone');
            return (
              <li key={`${x.type}:${x.id}`} className="flex flex-wrap items-center gap-3 py-3" data-testid="ad-exclusion" data-type={x.type}>
                <div className="min-w-0 flex-1 basis-60">
                  <Link href={`/${x.type}s/${encodeURIComponent(x.id)}`} className={`${linkClass} own-dir break-words font-medium`} dir="auto">{name}</Link>
                  <p className="break-words text-sm text-fg" dir="auto">{x.reason}</p>
                  <p className="text-xs text-fg-muted">
                    {t(`ads.places.kinds.${x.type}`)}{t('common.sep')}<UserName id={x.createdBy} showEmail={false} />{t('common.sep')}<LocalTime value={x.createdAt} />
                  </p>
                </div>
                {canManage && (
                  <ConfirmButton
                    label={t('ads.places.allow')}
                    busy={busy === `${x.type}:${x.id}`}
                    disabled={busy !== null}
                    title={t('ads.places.allowTitle', { name })}
                    body={t('ads.places.allowBody')}
                    confirmLabel={t('ads.places.allow')}
                    testId="ad-exclusion-remove"
                    onConfirm={() => run(`${x.type}:${x.id}`, () => removeAdExclusion(x.type, x.id))}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </HelpCard>
  );
}
