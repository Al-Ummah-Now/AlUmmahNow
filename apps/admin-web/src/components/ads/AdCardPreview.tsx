'use client';

import { useLanguage } from '@/i18n/I18nProvider';
import type { AdMedia } from '@/lib/ads/model';

/** The card as people see it: "Ad", whose link it is, and the media. */
export function AdCardPreview({ media, name }: { media: AdMedia | null; name: string }) {
  const { t } = useLanguage();
  return (
    <figure className="min-w-0" data-testid="ad-preview">
      <figcaption className="mb-1 text-sm text-fg">{t('ads.form.preview')}</figcaption>
      <div className="rounded-xl border border-border bg-surface-2 p-3" data-help-exempt="a picture of the ad's card">
        <p className="mb-2 flex min-w-0 items-center gap-2 text-sm">
          <span className="shrink-0 rounded-md border border-fg-muted px-2 text-xs font-bold leading-5 text-fg" data-help-exempt="the ad's own label, as people see it">{t('ads.form.label')}</span>
          <bdi className="min-w-0 truncate font-semibold text-fg">{name || '—'}</bdi>
        </p>
        {media ? <AdMediaView media={media} label={t('ads.video')} className="aspect-video w-full rounded-lg object-cover" /> : <span className="grid aspect-video w-full place-items-center rounded-lg border border-dashed border-border text-sm text-fg-muted">{t('ads.form.noMedia')}</span>}
      </div>
    </figure>
  );
}

function AdMediaView({ media, label, className }: { media: AdMedia; label: string; className: string }) {
  if (media.video) return <video src={media.video} poster={media.image} className={className} muted playsInline controls preload="metadata" aria-label={label} />;
  // eslint-disable-next-line @next/next/no-img-element -- served by our image host
  return <img src={media.image} alt="" className={className} />;
}
