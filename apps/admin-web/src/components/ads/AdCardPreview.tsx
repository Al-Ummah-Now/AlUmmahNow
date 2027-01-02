'use client';

import type { AdLanguage } from '@al-ummah/shared-types';
import { useLanguage } from '@/i18n/I18nProvider';
import { createTranslator } from '@/i18n/translate';

export interface AdPreview {
  language: AdLanguage;
  sponsor: string;
  headline: string;
  body: string | null;
  alt: string;
  imageUrl: string;
  linkUrl: string;
}

/** The domain the card names, as the public answer computes it; nothing while the link is being typed. */
function domainOf(link: string): string {
  try {
    return new URL(link).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** The card as people see it on a phone, in the ad's own language whatever the admin's is. */
export function AdCardPreview({ ad, name }: { ad: AdPreview; name?: string }) {
  const { t } = useLanguage();
  const own = createTranslator(ad.language);
  const domain = domainOf(ad.linkUrl);
  return (
    <figure data-testid={`ad-preview-${ad.language}`}>
      {name && <figcaption className="mb-1 text-xs text-fg-muted">{name}</figcaption>}
      <div lang={ad.language} dir={ad.language === 'ar' ? 'rtl' : 'ltr'} className="rounded-lg border border-border bg-surface-2 p-3 text-start" data-help-exempt="a picture of the ad's card, inside a card that has help">
        <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3">
          {ad.imageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- served by our image host
            <img src={ad.imageUrl} alt={ad.alt} className="aspect-square w-full rounded object-cover" />
          ) : (
            <span className="grid aspect-square w-full place-items-center rounded border border-dashed border-border p-1 text-center text-xs text-fg-muted">{t('ads.form.noPicture')}</span>
          )}
          <div className="min-w-0">
            <p className="flex items-center gap-2 text-sm">
              <span className="shrink-0 rounded border border-fg-muted px-1.5 text-xs font-bold text-fg" data-help-exempt="the ad's own label, as people see it">{own('ads.card.label')}</span>
              <span className="min-w-0 truncate font-semibold text-fg">{ad.sponsor || '—'}</span>
            </p>
            <p className="mt-1 [overflow-wrap:anywhere] font-bold leading-snug text-fg rtl:leading-relaxed">{ad.headline || '—'}</p>
            {ad.body && <p className="mt-1 [overflow-wrap:anywhere] text-sm text-fg-muted">{ad.body}</p>}
            {domain && <p className="mt-2 [overflow-wrap:anywhere] text-sm font-semibold text-link">{own('ads.card.open', { domain })}</p>}
          </div>
        </div>
      </div>
    </figure>
  );
}
