'use client';

import { useState, type ReactNode } from 'react';
import { AD_PRIORITY_LABELS, AD_SURFACES, AD_SURFACE_LABELS, numberFormat, type AdView } from '@al-ummah/shared-types';
import { ActionFeedback, ConfirmButton } from '@/components/content/actions';
import { EmptyState, MetaLine, smallButtonClass } from '@/components/content/parts';
import { DataTable } from '@/components/list/DataTable';
import { EditorDialog } from '@/components/settings';
import { Switch } from '@/components/Switch';
import { linkClass, primaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { adLinkName, adScheduleText } from '@/lib/ads/model';
import { deleteAd, turnAd } from '@/lib/api/ads';
import { AdForm } from './AdForm';
import { useAdsAction } from './useAdsAction';

/** What the name doesn't say about the link: what follows the domain, and for an app's page the store too. */
function rest({ link, name }: AdView): string {
  const url = new URL(link);
  const domain = adLinkName(link);
  return `${domain === name ? '' : domain}${url.pathname}${url.search}`.replace(/^\/$/, '');
}

/** Every ad: "New ad" above them, and a form in a dialog for it and for Edit. */
export function AdsList({ title, ads, children }: { title: string; ads: AdView[]; /** Between the title and the ads */ children: ReactNode }) {
  const { t, locale } = useLanguage();
  const [editing, setEditing] = useState<AdView | 'new' | null>(null);
  const { run, busy, error } = useAdsAction();
  const toggle = (ad: AdView) => <Switch testId="ad-on" checked={ad.on} disabled={busy} onChange={(on) => void run('turn', () => turnAd(ad.id, on))} label={t('ads.onOf', { name: ad.name })} bare />;
  const n = numberFormat(locale);
  const where = (ad: AdView) => AD_SURFACES.filter((s) => ad.surfaces.includes(s)).map((s) => AD_SURFACE_LABELS[s][locale]).join(t('common.listSep'));
  return (
    <>
      <div className="mb-4 flex items-center justify-between gap-4">
        <h1 className="text-3xl font-bold text-fg">{title}</h1>
        <button type="button" className={primaryButtonClass} aria-haspopup="dialog" onClick={() => setEditing('new')} data-testid="ad-new">{t('ads.new')}</button>
      </div>
      {children}
      <ActionFeedback error={error} message={null} testId="ads-feedback" />
      {!ads.length ? (
        <EmptyState>{t('ads.empty')}</EmptyState>
      ) : (
        <DataTable
          rows={ads}
          caption={t('nav.ads')}
          testId="ads-table"
          columns={[
            {
              id: 'ad',
              header: t('ads.ad'),
              primary: true,
              cell: (ad) => (
                <>
                <div className="flex items-center gap-3">
                  <span className="relative shrink-0">
                    {/* eslint-disable-next-line @next/next/no-img-element -- served by our image host */}
                    <img src={ad.media.image} alt="" loading="lazy" className="h-[2.8125rem] w-20 rounded object-cover" />
                    {ad.media.video && <span className="absolute bottom-1 end-1 rounded bg-fg/80 px-1.5 text-xs leading-5 text-surface">{t('ads.video')}</span>}
                  </span>
                  <div className="min-w-0">
                    <a href={ad.link} target="_blank" rel="noopener noreferrer" className={`${linkClass} text-sm font-semibold [overflow-wrap:break-word]`}><bdi>{ad.name}</bdi></a>
                    {rest(ad) && <p className="truncate text-left text-xs text-fg-muted rtl:text-right" dir="ltr">{rest(ad)}</p>}
                  </div>
                </div>
                <MetaLine locale={locale} className="mt-2 block text-sm text-fg-muted md:hidden" parts={[where(ad), adScheduleText(ad, locale), t('ads.priorityOf', { priority: AD_PRIORITY_LABELS[ad.priority][locale] })]} />
                <MetaLine locale={locale} className="block text-sm text-fg md:hidden" parts={[t('ads.shownOf', { count: n.format(ad.shown) }), t('ads.openedOf', { count: n.format(ad.opened) })]} />
                </>
              ),
            },
            { id: 'position', header: t('ads.form.position'), wide: true, width: 'md:w-28', cell: (ad) => <span className="text-sm">{where(ad)}</span> },
            { id: 'schedule', header: t('ads.form.schedule'), wide: true, width: 'md:w-32', cell: (ad) => <span className="text-sm">{adScheduleText(ad, locale)}</span> },
            { id: 'priority', header: t('ads.form.priority'), wide: true, width: 'md:w-24', cell: (ad) => <span className="text-sm">{AD_PRIORITY_LABELS[ad.priority][locale]}</span> },
            { id: 'shown', header: t('ads.shown'), wide: true, width: 'md:w-20', cell: (ad) => <span className="text-sm tabular-nums">{n.format(ad.shown)}</span> },
            { id: 'opened', header: t('ads.opened'), wide: true, width: 'md:w-24', cell: (ad) => <span className="text-sm tabular-nums">{n.format(ad.opened)}</span> },
            { id: 'on', header: t('ads.on'), wide: true, width: 'md:w-20', cell: toggle },
            {
              id: 'actions', header: <span className="sr-only">{t('ads.actions')}</span>, footer: true, align: 'end', width: 'md:w-44',
              cell: (ad) => (
                <div className="flex w-full items-center justify-end gap-2">
                  <span className="me-auto md:hidden">{toggle(ad)}</span>
                  <button type="button" className={smallButtonClass} aria-haspopup="dialog" onClick={() => setEditing(ad)} data-testid="ad-edit">{t('ads.edit')}</button>
                  <ConfirmButton label={t('ads.delete')} busy={busy} danger title={t('ads.deleteTitle')} body={t('ads.deleteBody')} confirmLabel={t('ads.delete')} testId="ad-delete" onConfirm={() => run('delete', () => deleteAd(ad.id))} />
                </div>
              ),
            },
          ]}
        />
      )}
      {editing && (
        <EditorDialog title={t(editing === 'new' ? 'ads.new' : 'ads.editTitle')} testId="ad" wide onClose={() => setEditing(null)}>
          <AdForm ad={editing === 'new' ? undefined : editing} onDone={() => setEditing(null)} />
        </EditorDialog>
      )}
    </>
  );
}
